/*
 * typeFunctionEvaluation.ts
 * Copyright (c) Microsoft Corporation.
 * Licensed under the MIT license.
 *
 * Implements ground evaluation of declarative type functions as described
 * in the "Type Functions via TypeForm-Returning __class_getitem__" proposal.
 *
 * A type function class is a non-generic class whose ``__class_getitem__``
 * overloads return ``TypeForm[R]``. In a type expression, ``C[A1, ..., An]``
 * denotes the payload ``R`` of the first matching overload after its pattern
 * bindings have been substituted. Evaluation never runs user code: it only
 * reads the declared signatures.
 *
 * An application whose arguments are still open (i.e. contain free type
 * variables) is kept opaque as an instance of the internal
 * ``typing._TypeFunctionApplication`` class. Substitution and later alias or
 * call-site specialization can make the arguments concrete, at which point
 * the application is evaluated.
 */

import { DiagnosticRule } from '../../common/diagnosticRules';
import { LocMessage } from '../../localization/localize';
import { ParamCategory, ParseNode, ParseNodeType } from '../../parser/parseNodes';
import { ConstraintSolution } from '../constraintSolution';
import { DeclarationType } from '../declaration';
import {
    AnyType,
    ClassType,
    combineTypes,
    FunctionParam,
    FunctionType,
    isAnyOrUnknown,
    isClassInstance,
    isFunction,
    isInstantiableClass,
    isOverloaded,
    isParamSpec,
    isPositionOnlySeparator,
    isTypeSame,
    isTypeVar,
    isTypeVarTuple,
    isUnion,
    isUnpacked,
    isUnpackedTypeVarTuple,
    OverloadedType,
    TupleTypeArg,
    Type,
    TypeVarType,
    UnknownType,
} from '../types';
import {
    applySolvedTypeVars,
    ClassMember,
    convertToInstance,
    convertToInstantiable,
    convertTypeToParamSpecValue,
    isTupleClass,
    lookUpClassMember,
    MemberAccessFlags,
    specializeTupleClass,
} from '../typeUtils';

// The proposal requires every implementation to allow at least 256 type
// function application steps. The default is higher so recursive type-level
// arithmetic (for example, Peano-encoded Add/Get) has room to evaluate.
// PYRIGHT_DTF_TYPE_FUNCTION_STEP_LIMIT can raise it further; values below the
// proposal minimum are ignored.
const minTypeFunctionApplicationSteps = 256;
const defaultMaxTypeFunctionApplicationSteps = 4096;

function getMaxTypeFunctionApplicationSteps(): number {
    const envValue = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env
        ?.PYRIGHT_DTF_TYPE_FUNCTION_STEP_LIMIT;
    const parsed = envValue !== undefined ? Number(envValue) : Number.NaN;
    if (Number.isFinite(parsed) && parsed >= minTypeFunctionApplicationSteps) {
        return Math.floor(parsed);
    }
    return defaultMaxTypeFunctionApplicationSteps;
}

const maxTypeFunctionApplicationSteps = getMaxTypeFunctionApplicationSteps();

// Evaluation is recursive, so the step limit alone can overflow the JS call
// stack before it is reached. Keep a separate depth cap; each step uses roughly
// three stack frames.
const maxTypeFunctionRecursionDepth = 512;

const typeFormName = 'TypeForm';
const typeFormTupleName = 'TypeFormTuple';

// Identifies the internal class used to represent an unevaluated type
// function application.
export function isTypeFunctionApplicationType(type: Type): boolean {
    const instanceType = convertToInstance(type);
    return isClassInstance(instanceType) && ClassType.isBuiltIn(instanceType, '_TypeFunctionApplication');
}

export interface TypeFunctionEvaluationContext {
    addDiagnostic(rule: DiagnosticRule, message: string, node: ParseNode): void;
    printType(type: Type): string;
    getTypingType(node: ParseNode, name: string): Type | undefined;
    getTupleClassType(): Type | undefined;
    getTypeOfMember(member: ClassMember): Type;
    assignType(destType: Type, srcType: Type): boolean;
}

export interface TypeFunctionSubscriptionResult {
    type: Type;
    isIncomplete: boolean;
}

interface EvaluationState {
    steps: number;
    depth: number;
    reportedStepLimit: boolean;
    errorNode: ParseNode;
}

type ArgsPattern = { kind: 'single'; item: Type } | { kind: 'tuple'; slots: Type[] };

interface TypeFunctionOverloadInfo {
    overload: FunctionType;
    payload: Type;
    pattern: ArgsPattern;
}

export function createTypeFunctionEvaluator(context: TypeFunctionEvaluationContext) {
    // Caches whether a type contains an unevaluated application. Type objects
    // are immutable and interned within an analysis, so a WeakMap is safe.
    const containsApplicationCache = new WeakMap<Type, boolean>();

    function getApplicationClassType(node: ParseNode): ClassType | undefined {
        const appClass = context.getTypingType(node, '_TypeFunctionApplication');
        return appClass && isInstantiableClass(appClass) ? appClass : undefined;
    }

    // Returns the payload R of a ``TypeForm[R]`` type, or undefined if the
    // supplied type is not a TypeForm.
    function getTypeFormPayload(type: Type | undefined): Type | undefined {
        if (!type) {
            return undefined;
        }

        if (isClassInstance(type) && ClassType.isBuiltIn(type, typeFormName)) {
            return type.priv.typeArgs?.[0] ?? AnyType.create();
        }

        return undefined;
    }

    function isTypeFormTupleType(type: Type): type is ClassType {
        return isClassInstance(type) && ClassType.isBuiltIn(type, typeFormTupleName);
    }

    // Determines whether the specified class is a type function class and, if
    // so, returns the ordered list of its TypeForm-returning overloads that
    // declare a usable ``args`` pattern.
    function getTypeFunctionOverloads(classType: ClassType): TypeFunctionOverloadInfo[] | undefined {
        // A type function class must not be generic. Generic classes are
        // excluded here; the checker reports the invalid declaration.
        if (classType.shared.typeParams.length > 0) {
            return undefined;
        }

        const candidates = getClassGetItemOverloads(classType);
        if (!candidates) {
            return undefined;
        }

        const result: TypeFunctionOverloadInfo[] = [];
        for (const overload of candidates) {
            const payload = getTypeFormPayload(FunctionType.getEffectiveReturnType(overload));
            if (!payload) {
                continue;
            }

            const pattern = getArgsPattern(overload);
            if (!pattern) {
                continue;
            }

            result.push({ overload, payload, pattern });
        }

        return result.length > 0 ? result : undefined;
    }

    // Returns the ``__class_getitem__`` function or overloads declared by a
    // class, or undefined if the class has no custom implementation.
    function getClassGetItemOverloads(classType: ClassType): FunctionType[] | undefined {
        // Evaluating signatures while the class is still being constructed can
        // recurse into the very annotation being analyzed. Recognize the
        // declaration syntax instead; the hook falls back to it.
        if (ClassType.isPartiallyEvaluated(classType)) {
            return undefined;
        }

        // Fast path: only classes that declare a custom __class_getitem__ can
        // be type functions. This skips the expensive member lookup for the
        // overwhelmingly common generic specializations (list[int], etc.).
        if (!ClassType.hasCustomClassGetItem(classType)) {
            return undefined;
        }

        const member = lookUpClassMember(
            classType,
            '__class_getitem__',
            MemberAccessFlags.SkipInstanceMembers | MemberAccessFlags.SkipAttributeAccessOverride
        );
        if (!member) {
            return undefined;
        }

        const memberType = context.getTypeOfMember(member);
        if (isFunction(memberType)) {
            return [memberType];
        }

        if (isOverloaded(memberType)) {
            return OverloadedType.getOverloads(memberType);
        }

        return undefined;
    }

    // Determines whether a class declares a TypeForm-returning
    // ``__class_getitem__``. This is the structural marker that allows the
    // class (or a protocol such as the documentation convention
    // ``TypeFunction``) to serve as the bound of a type function variable.
    function hasTypeFormReturningClassGetItem(classType: ClassType): boolean {
        // A type function class must not be generic. This also keeps the
        // common generic specialization path (list[int], etc.) fast.
        if (classType.shared.typeParams.length > 0) {
            return false;
        }

        const overloads = getClassGetItemOverloads(classType);
        if (overloads) {
            return overloads.some(
                (overload) => getTypeFormPayload(FunctionType.getEffectiveReturnType(overload)) !== undefined
            );
        }

        // Signatures may not be analyzable yet, for example while a type
        // function's own recursive overload return annotation is being
        // evaluated. Fall back to the declared annotation syntax.
        return declaresTypeFormReturnSyntax(classType);
    }

    // Recognizes a class whose ``__class_getitem__`` declarations annotate
    // their return type with ``TypeForm[...]`` in source, without requiring the
    // signatures to be fully analyzed. This breaks the cycle for recursive
    // overloads such as ``tuple[Func[First], *Foreach[Func, *Rest]]``.
    function declaresTypeFormReturnSyntax(classType: ClassType): boolean {
        const symbol = ClassType.getSymbolTable(classType).get('__class_getitem__');
        if (!symbol) {
            return false;
        }

        return symbol.getDeclarations().some((decl) => {
            if (decl.type !== DeclarationType.Function) {
                return false;
            }

            return isTypeFormAnnotationSyntax(decl.node.d.returnAnnotation);
        });
    }

    function isTypeFormAnnotationSyntax(node: ParseNode | undefined): boolean {
        if (!node) {
            return false;
        }

        if (node.nodeType === ParseNodeType.Index) {
            node = node.d.leftExpr;
        }

        if (node.nodeType === ParseNodeType.Name) {
            return node.d.value === typeFormName;
        }

        if (node.nodeType === ParseNodeType.MemberAccess) {
            return node.d.member.d.value === typeFormName;
        }

        return false;
    }

    // Extracts the ``args`` parameter pattern of a type function overload.
    function getArgsPattern(overload: FunctionType): ArgsPattern | undefined {
        const params = overload.shared.parameters;
        if (params.length < 2) {
            return undefined;
        }

        const paramType = convertToInstance(FunctionType.getParamType(overload, 1));

        if (isClassInstance(paramType) && ClassType.isBuiltIn(paramType, typeFormName)) {
            const item = paramType.priv.typeArgs?.[0];
            return item ? { kind: 'single', item } : undefined;
        }

        if (isTypeFormTupleType(paramType)) {
            return { kind: 'tuple', slots: paramType.priv.typeArgs ?? [] };
        }

        return undefined;
    }

    function getArgumentListType(argTypes: Type[], isUnpacked = false): Type {
        const tupleClass = context.getTupleClassType();
        if (!tupleClass || !isInstantiableClass(tupleClass)) {
            return UnknownType.create();
        }

        const tupleTypeArgs: TupleTypeArg[] = argTypes.map((argType) => ({
            type: argType,
            isUnbounded: false,
        }));

        return convertToInstance(
            specializeTupleClass(tupleClass, tupleTypeArgs, /* isTypeArgExplicit */ true, isUnpacked)
        );
    }

    // Creates an opaque representation of an unevaluated type function
    // application. The function is stored as the first type argument and the
    // argument list as an (unpacked) tuple type in the second.
    function createTypeFunctionApplication(
        errorNode: ParseNode,
        fnType: Type,
        argTypes: Type[],
        isUnpacked = false
    ): Type {
        const appClass = getApplicationClassType(errorNode);
        if (!appClass) {
            // The internal marker class is unavailable (for example, because a
            // custom typeshed is in use). Fall back to the callee type.
            return convertToInstance(fnType);
        }

        const argsType = getArgumentListType(
            argTypes.map((t) => convertToInstance(t)),
            isUnpacked
        );
        return ClassType.specialize(ClassType.cloneAsInstance(appClass), [convertToInstance(fnType), argsType]);
    }

    function getApplicationParts(type: Type): { fnType: Type; argsType: Type } | undefined {
        if (!isTypeFunctionApplicationType(type)) {
            return undefined;
        }

        const instanceType = convertToInstance(type);
        if (!isClassInstance(instanceType)) {
            return undefined;
        }

        const typeArgs = instanceType.priv.typeArgs;
        if (!typeArgs || typeArgs.length !== 2) {
            return undefined;
        }

        return { fnType: typeArgs[0], argsType: typeArgs[1] };
    }

    function isOpenType(type: Type, recursionCount = 0): boolean {
        if (recursionCount > 8) {
            return false;
        }

        if (isTypeVar(type)) {
            return true;
        }

        if (isUnion(type)) {
            return type.priv.subtypes.some((subtype) => isOpenType(subtype, recursionCount + 1));
        }

        if (isClassInstance(type) || isInstantiableClass(type)) {
            if (type.priv.typeArgs?.some((typeArg) => isOpenType(typeArg, recursionCount + 1))) {
                return true;
            }

            if (type.priv.tupleTypeArgs?.some((typeArg) => isOpenType(typeArg.type, recursionCount + 1))) {
                return true;
            }

            return false;
        }

        if (isFunction(type)) {
            return (
                type.shared.parameters.some((param) => isOpenType(param._type, recursionCount + 1)) ||
                (!!FunctionType.getEffectiveReturnType(type) &&
                    isOpenType(FunctionType.getEffectiveReturnType(type)!, recursionCount + 1))
            );
        }

        return false;
    }

    // Determines whether a pattern TypeVar is bound to something that licenses
    // type function application. The proposal treats the bound structurally:
    // any class (or protocol) with a TypeForm-returning ``__class_getitem__``
    // can serve as the bound.
    function isTypeFunctionReference(type: Type): boolean {
        if (isAnyOrUnknown(type)) {
            return true;
        }

        if (isTypeVar(type)) {
            const bound = type.shared.boundType;
            return !!bound && isTypeFunctionReference(bound);
        }

        const instantiable = convertToInstantiable(type);
        if (isInstantiableClass(instantiable)) {
            return hasTypeFormReturningClassGetItem(instantiable);
        }

        return false;
    }

    function bindPatternTypeVar(pattern: TypeVarType, actual: Type, bindings: ConstraintSolution): boolean {
        const existing = bindings.getMainSolutionSet().getType(pattern);
        if (existing) {
            return isTypeSame(existing, actual);
        }

        const bound = pattern.shared.boundType;
        if (bound) {
            if (isTypeFunctionReference(bound)) {
                if (!isTypeFunctionReference(actual)) {
                    return false;
                }
            } else if (!context.assignType(convertToInstance(bound), convertToInstance(actual))) {
                return false;
            }
        }

        if (TypeVarType.hasConstraints(pattern)) {
            const matchesConstraint = pattern.shared.constraints.some((constraint) =>
                context.assignType(convertToInstance(constraint), convertToInstance(actual))
            );
            if (!matchesConstraint) {
                return false;
            }
        }

        bindings.setType(pattern, convertToInstance(actual));
        return true;
    }

    // Matches a ``Callable[...]`` pattern against an actual function type.
    // A ParamSpec pattern (``Callable[P, R]``) captures the entire parameter
    // list; a concrete parameter list is matched slot by slot.
    function matchFunctionPattern(pattern: FunctionType, actual: FunctionType, bindings: ConstraintSolution): boolean {
        const paramSpec = FunctionType.getParamSpecFromArgsKwargs(pattern);
        if (paramSpec) {
            const paramSpecValue = convertTypeToParamSpecValue(actual);
            const existing = bindings.getMainSolutionSet().getType(paramSpec);
            if (existing) {
                return isTypeSame(existing, paramSpecValue);
            }
            bindings.setType(paramSpec, paramSpecValue);
        } else if (!FunctionType.isGradualCallableForm(pattern)) {
            // Ignore the synthetic positional-only separator when comparing
            // parameter lists; it is an implementation detail of Callable.
            const patternParams = pattern.shared.parameters.filter((param) => !isPositionOnlySeparator(param));
            const actualParams = actual.shared.parameters.filter((param) => !isPositionOnlySeparator(param));

            if (!matchFunctionParameters(patternParams, actualParams, bindings)) {
                return false;
            }
        }

        const patternReturn = FunctionType.getEffectiveReturnType(pattern);
        const actualReturn = FunctionType.getEffectiveReturnType(actual);
        if (!patternReturn || !actualReturn) {
            return true;
        }
        return matchTypePattern(patternReturn, actualReturn, bindings);
    }

    interface SequencePatternSpec<T> {
        isVariadic: (item: T) => boolean;
        matchItem: (pattern: T, actual: T, bindings: ConstraintSolution) => boolean;
        bindVariadic: (pattern: T, captured: T[], bindings: ConstraintSolution) => boolean;
        allowEmptyVariadicCapture: boolean;
    }

    // Matches a sequence containing at most one variadic slot. This is the
    // shared engine for TypeFormTuple arguments, tuple elements, generic type
    // arguments, and Callable parameters.
    function matchSequencePattern<T>(
        patternItems: readonly T[],
        actualItems: readonly T[],
        spec: SequencePatternSpec<T>,
        bindings: ConstraintSolution
    ): boolean {
        const variadicIndex = patternItems.findIndex((item) => spec.isVariadic(item));

        if (variadicIndex < 0) {
            if (patternItems.length !== actualItems.length) {
                return false;
            }

            return patternItems.every((item, index) => spec.matchItem(item, actualItems[index], bindings));
        }

        for (let i = variadicIndex + 1; i < patternItems.length; i++) {
            if (spec.isVariadic(patternItems[i])) {
                return false;
            }
        }

        const tailCount = patternItems.length - variadicIndex - 1;
        if (actualItems.length < variadicIndex + tailCount) {
            return false;
        }

        for (let i = 0; i < variadicIndex; i++) {
            if (!spec.matchItem(patternItems[i], actualItems[i], bindings)) {
                return false;
            }
        }

        const tailStart = actualItems.length - tailCount;
        for (let i = 0; i < tailCount; i++) {
            if (!spec.matchItem(patternItems[variadicIndex + 1 + i], actualItems[tailStart + i], bindings)) {
                return false;
            }
        }

        const captured = actualItems.slice(variadicIndex, tailStart);
        if (captured.length === 0 && patternItems.length === 1 && !spec.allowEmptyVariadicCapture) {
            return false;
        }

        return spec.bindVariadic(patternItems[variadicIndex], captured, bindings);
    }

    function bindTypeVarTuple(variadicType: Type, capturedTypes: Type[], bindings: ConstraintSolution): boolean {
        if (!isTypeVarTuple(variadicType)) {
            return false;
        }

        const capturedType = getArgumentListType(
            capturedTypes.map((type) => convertToInstance(type)),
            /* isUnpacked */ true
        );
        const existingBinding = bindings.getMainSolutionSet().getType(variadicType);
        if (existingBinding) {
            return isTypeSame(existingBinding, capturedType);
        }

        bindings.setType(variadicType, capturedType);
        return true;
    }

    function matchTypeSequence(
        patternTypes: Type[],
        actualTypes: Type[],
        bindings: ConstraintSolution,
        allowEmptyVariadicCapture: boolean
    ): boolean {
        return matchSequencePattern(
            patternTypes,
            actualTypes,
            {
                isVariadic: (type) => isTypeVarTuple(type) || isUnpackedTypeVarTuple(convertToInstance(type)),
                matchItem: (pattern, actual, bindings) => matchTypePattern(pattern, actual, bindings),
                bindVariadic: (variadic, captured, bindings) => bindTypeVarTuple(variadic, captured, bindings),
                allowEmptyVariadicCapture,
            },
            bindings
        );
    }

    // Matches the elements of a tuple pattern against a tuple type. A
    // TypeVarTuple inside the pattern captures any number of concrete tuple
    // elements, mirroring the behavior of TypeFormTuple at the top level.
    function matchTuplePatternArgs(
        patternArgs: TupleTypeArg[],
        actualArgs: TupleTypeArg[],
        bindings: ConstraintSolution
    ): boolean {
        return matchSequencePattern(
            patternArgs,
            actualArgs,
            {
                isVariadic: (arg) => isTypeVarTuple(arg.type),
                matchItem: (pattern, actual, bindings) => {
                    if (pattern.isUnbounded !== actual.isUnbounded) {
                        return false;
                    }
                    return matchTypePattern(pattern.type, actual.type, bindings);
                },
                bindVariadic: (pattern, captured, bindings) => {
                    if (captured.some((arg) => arg.isUnbounded)) {
                        return false;
                    }
                    return bindTypeVarTuple(
                        pattern.type,
                        captured.map((arg) => arg.type),
                        bindings
                    );
                },
                allowEmptyVariadicCapture: true,
            },
            bindings
        );
    }

    function matchFunctionParameters(
        patternParams: FunctionParam[],
        actualParams: FunctionParam[],
        bindings: ConstraintSolution
    ): boolean {
        return matchSequencePattern(
            patternParams,
            actualParams,
            {
                isVariadic: (param) => isUnpackedTypeVarTuple(param._type),
                matchItem: (pattern, actual, bindings) =>
                    pattern.category === actual.category && matchTypePattern(pattern._type, actual._type, bindings),
                bindVariadic: (pattern, captured, bindings) => {
                    if (captured.some((param) => param.category !== ParamCategory.Simple)) {
                        return false;
                    }
                    return bindTypeVarTuple(
                        pattern._type,
                        captured.map((param) => param._type),
                        bindings
                    );
                },
                allowEmptyVariadicCapture: true,
            },
            bindings
        );
    }

    function matchTypePattern(pattern: Type, actual: Type, bindings: ConstraintSolution): boolean {
        if (isTypeVar(pattern)) {
            if (isTypeVarTuple(pattern) || isParamSpec(pattern)) {
                return false;
            }

            return bindPatternTypeVar(pattern, actual, bindings);
        }

        if (isAnyOrUnknown(actual)) {
            return true;
        }

        if (isUnion(actual) || isUnion(pattern)) {
            // Distributing a pattern across a union is not part of the v1
            // matching relation; only an identical type matches.
            return isTypeSame(pattern, actual);
        }

        const instPattern = convertToInstance(pattern);
        const instActual = convertToInstance(actual);

        if (isTypeSame(instPattern, instActual)) {
            return true;
        }

        // Literal values must match exactly; a shared base class (e.g. bool)
        // is not sufficient.
        if (
            (isClassInstance(instPattern) && instPattern.priv.literalValue !== undefined) ||
            (isClassInstance(instActual) && instActual.priv.literalValue !== undefined)
        ) {
            return false;
        }

        if (isFunction(instPattern) && isFunction(instActual)) {
            return matchFunctionPattern(instPattern, instActual, bindings);
        }

        if (isClassInstance(instPattern) && isClassInstance(instActual)) {
            if (!ClassType.isSameGenericClass(instPattern, instActual)) {
                return false;
            }

            // Compare tuple elements structurally, including variadic tails.
            if (isTupleClass(instPattern) || isTupleClass(instActual)) {
                const patternArgs = instPattern.priv.tupleTypeArgs;
                const actualArgs = instActual.priv.tupleTypeArgs;
                if (!patternArgs || !actualArgs) {
                    return false;
                }

                return matchTuplePatternArgs(patternArgs, actualArgs, bindings);
            }

            const patternArgs = instPattern.priv.typeArgs;
            if (!patternArgs || patternArgs.length === 0) {
                return true;
            }

            const actualArgs = instActual.priv.typeArgs;
            if (!actualArgs) {
                return false;
            }

            return matchTypeSequence(patternArgs, actualArgs, bindings, /* allowEmptyVariadicCapture */ true);
        }

        return false;
    }

    // Matches the argument list against a ``TypeFormTuple[...]`` pattern. A
    // trailing (or interior) TypeVarTuple captures a variable number of
    // arguments.
    function matchArgList(slots: Type[], args: Type[], bindings: ConstraintSolution): boolean {
        // The proposal gives ``TypeFormTuple[*Ts]`` with an empty capture no
        // meaning: a subscription always supplies at least one argument.
        return matchTypeSequence(slots, args, bindings, /* allowEmptyVariadicCapture */ false);
    }

    function expandArgumentList(argsType: Type): { args: Type[]; isOpen: boolean } {
        const args: Type[] = [];
        let isOpen = false;

        const instArgsType = convertToInstance(argsType);
        if (!isClassInstance(instArgsType) || !isTupleClass(instArgsType) || !instArgsType.priv.tupleTypeArgs) {
            return { args: [instArgsType], isOpen: isOpenType(instArgsType) };
        }

        const addEntry = (type: Type) => {
            if (isTypeVarTuple(type)) {
                isOpen = true;
                return;
            }

            if (isClassInstance(type) && type.priv.isUnpacked) {
                const packed = ClassType.cloneForPacked(type);
                if (
                    isTupleClass(packed) &&
                    packed.priv.tupleTypeArgs &&
                    !packed.priv.tupleTypeArgs.some((entry) => entry.isUnbounded)
                ) {
                    packed.priv.tupleTypeArgs.forEach((entry) => addEntry(entry.type));
                } else {
                    // An unpacked application or other type with unknown
                    // length; let the caller treat it as open.
                    args.push(packed);
                    isOpen = true;
                }
                return;
            }

            if (isUnpackedTypeVarTuple(type)) {
                isOpen = true;
                return;
            }

            args.push(type);
        };

        instArgsType.priv.tupleTypeArgs.forEach((entry) => addEntry(entry.type));

        return { args, isOpen };
    }

    // Subscription arguments arrive as one type per comma-separated entry. An
    // unpacked fixed-length tuple (for example ``Get[0, *Some]`` where
    // ``Some = tuple[A, B, C]``) therefore still occupies a single argument
    // slot at this point. Expand those entries before overload matching so the
    // type function sees the same argument list as an explicit spread.
    function expandUnpackedSubscriptionArgs(args: Type[]): { args: Type[]; isOpen: boolean } {
        const expanded: Type[] = [];
        let isOpen = false;

        const addArg = (arg: Type) => {
            if (!isUnpacked(arg)) {
                expanded.push(arg);
                return;
            }

            const instArg = convertToInstance(arg);
            if (
                isClassInstance(instArg) &&
                isTupleClass(instArg) &&
                instArg.priv.tupleTypeArgs &&
                !isOpenType(instArg) &&
                !instArg.priv.tupleTypeArgs.some((entry) => entry.isUnbounded)
            ) {
                instArg.priv.tupleTypeArgs.forEach((entry) => addArg(entry.type));
                return;
            }

            // An unknown-length unpack cannot be expanded eagerly. Keep the
            // application opaque so that a later substitution can evaluate it
            // once the type variable tuple is bound.
            isOpen = true;
        };

        args.forEach(addArg);
        return { args: expanded, isOpen };
    }

    function reportExceededStepLimit(state: EvaluationState, classType: ClassType) {
        if (state.reportedStepLimit) {
            return;
        }

        state.reportedStepLimit = true;
        context.addDiagnostic(
            DiagnosticRule.reportInvalidTypeForm,
            LocMessage.typeFunctionExceededStepLimit().format({
                name: classType.shared.name,
                limit: maxTypeFunctionApplicationSteps,
            }),
            state.errorNode
        );
    }

    function reportNoMatchingOverload(classType: ClassType, args: Type[], state: EvaluationState) {
        const argsText = args.map((arg) => context.printType(convertToInstance(arg))).join(', ');
        context.addDiagnostic(
            DiagnosticRule.reportInvalidTypeForm,
            LocMessage.typeFunctionNoMatchingOverload().format({
                name: classType.shared.name,
                args: argsText,
            }),
            state.errorNode
        );
    }

    // Evaluates a concrete application of a type function class. The
    // returned type is instance-level.
    function evaluateWithOverloads(
        classType: ClassType,
        overloadInfos: TypeFunctionOverloadInfo[],
        args: Type[],
        state: EvaluationState
    ): Type {
        state.steps++;
        if (state.steps > maxTypeFunctionApplicationSteps) {
            reportExceededStepLimit(state, classType);
            return AnyType.create();
        }

        if (state.depth >= maxTypeFunctionRecursionDepth) {
            reportExceededStepLimit(state, classType);
            return AnyType.create();
        }

        state.depth++;
        try {
            return evaluateWithOverloadsCore(classType, overloadInfos, args, state);
        } finally {
            state.depth--;
        }
    }

    function evaluateWithOverloadsCore(
        classType: ClassType,
        overloadInfos: TypeFunctionOverloadInfo[],
        args: Type[],
        state: EvaluationState
    ): Type {
        if (args.some((arg) => isOpenType(convertToInstance(arg)))) {
            return createTypeFunctionApplication(
                state.errorNode,
                convertToInstance(classType),
                args.map((arg) => convertToInstance(arg))
            );
        }

        for (const info of overloadInfos) {
            const bindings = new ConstraintSolution();

            let matched: boolean;
            if (info.pattern.kind === 'single') {
                matched = args.length === 1 && matchTypePattern(info.pattern.item, args[0], bindings);
            } else {
                matched = matchArgList(info.pattern.slots, args, bindings);
            }

            if (!matched) {
                continue;
            }

            const substituted = applySolvedTypeVars(info.payload, bindings);
            return evaluatePayload(substituted, state);
        }

        reportNoMatchingOverload(classType, args, state);
        return AnyType.create();
    }

    // Recursively evaluates the payload of a ``TypeForm[R]`` result template:
    // unwraps nested TypeForms, evaluates applications, and flattens tuple
    // templates that contain unpacked items.
    function evaluatePayload(type: Type, state: EvaluationState): Type {
        const typeFormPayload = getTypeFormPayload(type);
        if (typeFormPayload) {
            return evaluatePayload(typeFormPayload, state);
        }

        if (isUnion(type)) {
            const newSubtypes = type.priv.subtypes.map((subtype) => evaluatePayload(subtype, state));
            return newSubtypes.every((subtype, index) => subtype === type.priv.subtypes[index])
                ? type
                : combineTypes(newSubtypes);
        }

        if (isFunction(type)) {
            // A nested type function application can appear in the return type
            // of a Callable payload, as in the recursive Curry definition.
            const returnType = FunctionType.getEffectiveReturnType(type);
            if (returnType) {
                const newReturnType = evaluatePayload(returnType, state);
                if (newReturnType !== returnType) {
                    return FunctionType.specialize(type, {
                        parameterTypes: type.shared.parameters.map((_, index) =>
                            FunctionType.getParamType(type, index)
                        ),
                        parameterDefaultTypes: type.shared.parameters.map((_, index) =>
                            FunctionType.getParamDefaultType(type, index)
                        ),
                        returnType: newReturnType,
                    });
                }
            }
            return type;
        }

        if (isClassInstance(type) || isInstantiableClass(type)) {
            const applicationParts = getApplicationParts(type);
            if (applicationParts) {
                return evaluateApplication(type, applicationParts, state);
            }

            const instanceType = convertToInstance(type, /* includeSubclasses */ false);
            if (isClassInstance(instanceType) && isTupleClass(instanceType) && instanceType.priv.tupleTypeArgs) {
                return evaluateTupleTemplate(instanceType, state);
            }

            if (type.priv.typeArgs && type.priv.typeArgs.length > 0) {
                let changed = false;
                const newTypeArgs = type.priv.typeArgs.map((typeArg) => {
                    const newTypeArg = evaluatePayload(typeArg, state);
                    if (newTypeArg !== typeArg) {
                        changed = true;
                    }
                    return newTypeArg;
                });

                if (changed) {
                    return ClassType.specialize(type, newTypeArgs, type.priv.isTypeArgExplicit);
                }
            }
        }

        return type;
    }

    function evaluateApplication(
        applicationType: Type,
        parts: { fnType: Type; argsType: Type },
        state: EvaluationState
    ): Type {
        const fnType = convertToInstance(parts.fnType);
        const { args, isOpen } = expandArgumentList(parts.argsType);
        const evaluatedArgs = args.map((arg) => evaluatePayload(arg, state));

        if (isOpen || evaluatedArgs.some((arg) => isOpenType(arg))) {
            // Keep the original application structure. Rebuilding it from the
            // expanded argument list would drop an open ``*Ts`` entry, which a
            // later substitution needs in order to expand the arguments.
            return applicationType;
        }

        if (isAnyOrUnknown(fnType)) {
            return fnType;
        }

        if (isTypeVar(fnType)) {
            // The callee type variable was not resolved. Keep the application
            // opaque so a later substitution can evaluate it.
            return createTypeFunctionApplication(
                state.errorNode,
                fnType,
                evaluatedArgs.map((a) => convertToInstance(a))
            );
        }

        const instantiableFn = convertToInstantiable(fnType);
        if (!isInstantiableClass(instantiableFn)) {
            context.addDiagnostic(
                DiagnosticRule.reportInvalidTypeForm,
                LocMessage.typeFunctionApplicationCallee(),
                state.errorNode
            );
            return AnyType.create();
        }

        const overloadInfos = getTypeFunctionOverloads(instantiableFn);
        if (!overloadInfos) {
            context.addDiagnostic(
                DiagnosticRule.reportInvalidTypeForm,
                LocMessage.typeFunctionApplicationCallee(),
                state.errorNode
            );
            return AnyType.create();
        }

        return evaluateWithOverloads(
            instantiableFn,
            overloadInfos,
            evaluatedArgs.map((a) => convertToInstance(a)),
            state
        );
    }

    // Expands an evaluated type into tuple entries when it is used as an
    // unpacked item inside a tuple template.
    function expandUnpackedResult(
        evaluatedType: Type,
        state: EvaluationState
    ): TupleTypeArg[] | { openType: Type } | undefined {
        if (isAnyOrUnknown(evaluatedType)) {
            return { openType: evaluatedType };
        }

        const instType = convertToInstance(evaluatedType, /* includeSubclasses */ false);
        if (isClassInstance(instType) && isTupleClass(instType) && instType.priv.tupleTypeArgs) {
            const result: TupleTypeArg[] = [];
            for (const entry of instType.priv.tupleTypeArgs) {
                if (isUnpackedTypeVarTuple(entry.type)) {
                    return undefined;
                }

                if (isClassInstance(entry.type) && entry.type.priv.isUnpacked) {
                    const packed = ClassType.cloneForPacked(entry.type);
                    if (isTupleClass(packed) && packed.priv.tupleTypeArgs) {
                        packed.priv.tupleTypeArgs.forEach((innerEntry) =>
                            result.push({
                                type: innerEntry.type,
                                isUnbounded: innerEntry.isUnbounded,
                            })
                        );
                        continue;
                    }

                    return undefined;
                }

                result.push({ type: entry.type, isUnbounded: entry.isUnbounded });
            }

            return result;
        }

        return undefined;
    }

    // Evaluates a ``tuple[...]`` template, flattening any unpacked items whose
    // evaluation yields a tuple type.
    function evaluateTupleTemplate(templateType: Type, state: EvaluationState): Type {
        const instTemplate = convertToInstance(templateType) as ClassType;
        if (!instTemplate.priv.tupleTypeArgs) {
            return templateType;
        }

        const newTupleArgs: TupleTypeArg[] = [];
        let changed = false;

        for (const entry of instTemplate.priv.tupleTypeArgs) {
            const isUnpackedItem =
                isUnpackedTypeVarTuple(entry.type) || (isClassInstance(entry.type) && !!entry.type.priv.isUnpacked);

            if (isUnpackedItem) {
                changed = true;

                if (isUnpackedTypeVarTuple(entry.type)) {
                    // An open variadic tail cannot be flattened here. Keep the
                    // template opaque by returning it unchanged.
                    newTupleArgs.push({ type: entry.type, isUnbounded: false });
                    continue;
                }

                const packedType = ClassType.cloneForPacked(entry.type as ClassType);
                const evaluatedInner = evaluatePayload(packedType, state);
                const expanded = expandUnpackedResult(evaluatedInner, state);

                if (Array.isArray(expanded)) {
                    newTupleArgs.push(...expanded);
                } else if (expanded && 'openType' in expanded) {
                    newTupleArgs.push({ type: expanded.openType, isUnbounded: true });
                } else {
                    context.addDiagnostic(
                        DiagnosticRule.reportInvalidTypeForm,
                        LocMessage.typeFunctionUnpackNotTuple(),
                        state.errorNode
                    );
                    newTupleArgs.push({ type: UnknownType.create(), isUnbounded: false });
                }

                continue;
            }

            if (entry.isUnbounded) {
                const evaluatedEntry = evaluatePayload(entry.type, state);
                if (evaluatedEntry !== entry.type) {
                    changed = true;
                }
                newTupleArgs.push({ ...entry, type: evaluatedEntry });
                continue;
            }

            const evaluatedEntry = evaluatePayload(entry.type, state);
            if (evaluatedEntry !== entry.type) {
                changed = true;
            }
            newTupleArgs.push({ type: evaluatedEntry, isUnbounded: false });
        }

        if (!changed) {
            return templateType;
        }

        const tupleClass = context.getTupleClassType();
        if (!tupleClass || !isInstantiableClass(tupleClass)) {
            return templateType;
        }

        return convertToInstance(
            specializeTupleClass(tupleClass, newTupleArgs, /* isTypeArgExplicit */ true),
            /* includeSubclasses */ false
        );
    }

    function createState(errorNode: ParseNode): EvaluationState {
        return { steps: 0, depth: 0, reportedStepLimit: false, errorNode };
    }

    // Entry point for a type expression ``C[A1, ..., An]`` where ``C`` is a
    // type function class or a type variable bound to one. Returns undefined
    // if the base type does not denote a type function.
    function evaluateSubscription(
        baseType: Type,
        argTypes: Type[],
        errorNode: ParseNode,
        preferOpaque = false
    ): TypeFunctionSubscriptionResult | undefined {
        if (isTypeVar(baseType)) {
            const bound = baseType.shared.boundType;
            if (!bound || !isTypeFunctionReference(bound)) {
                return undefined;
            }

            return {
                type: createTypeFunctionApplication(
                    errorNode,
                    baseType,
                    argTypes.map((arg) => convertToInstance(arg))
                ),
                isIncomplete: false,
            };
        }

        if (!isInstantiableClass(baseType)) {
            return undefined;
        }

        // A recursive reference inside a type function's own overload return
        // annotation must not trigger analysis of the signatures that are
        // currently being analyzed. Keep the application opaque.
        if (preferOpaque && declaresTypeFormReturnSyntax(baseType)) {
            return {
                type: createTypeFunctionApplication(
                    errorNode,
                    convertToInstance(baseType),
                    argTypes.map((arg) => convertToInstance(arg))
                ),
                isIncomplete: false,
            };
        }

        // Generic classes are not type functions (the checker reports the
        // inconsistent declaration), but a use site should still fall back to
        // ordinary class specialization rather than silently evaluating.
        const overloadInfos = getTypeFunctionOverloads(baseType);
        if (!overloadInfos) {
            // The signatures may not be analyzable yet (recursive overload
            // return annotations). If the declaration still looks like a type
            // function, keep the application opaque.
            if (baseType.shared.typeParams.length === 0 && declaresTypeFormReturnSyntax(baseType)) {
                return {
                    type: createTypeFunctionApplication(
                        errorNode,
                        convertToInstance(baseType),
                        argTypes.map((arg) => convertToInstance(arg))
                    ),
                    isIncomplete: false,
                };
            }

            return undefined;
        }

        const expandedArgs = expandUnpackedSubscriptionArgs(argTypes);
        if (expandedArgs.isOpen) {
            return {
                type: createTypeFunctionApplication(
                    errorNode,
                    convertToInstance(baseType),
                    argTypes.map((arg) => convertToInstance(arg))
                ),
                isIncomplete: false,
            };
        }

        const state = createState(errorNode);
        const evaluated = evaluateWithOverloads(
            baseType,
            overloadInfos,
            expandedArgs.args.map((arg) => convertToInstance(arg)),
            state
        );

        return { type: evaluated, isIncomplete: false };
    }

    function containsApplication(type: Type, recursionCount = 0): boolean {
        if (recursionCount > 16) {
            return false;
        }

        const cached = containsApplicationCache.get(type);
        if (cached !== undefined) {
            return cached;
        }

        let result = false;

        if (isTypeFunctionApplicationType(type)) {
            result = true;
        } else if (isUnion(type)) {
            result = type.priv.subtypes.some((subtype) => containsApplication(subtype, recursionCount + 1));
        } else if (isClassInstance(type) || isInstantiableClass(type)) {
            result =
                type.priv.typeArgs?.some((typeArg) => containsApplication(typeArg, recursionCount + 1)) === true ||
                type.priv.tupleTypeArgs?.some((typeArg) => containsApplication(typeArg.type, recursionCount + 1)) ===
                    true;
        } else if (isFunction(type)) {
            result =
                type.shared.parameters.some((param) => containsApplication(param._type, recursionCount + 1)) ||
                (FunctionType.getEffectiveReturnType(type) !== undefined &&
                    containsApplication(FunctionType.getEffectiveReturnType(type)!, recursionCount + 1));
        }

        containsApplicationCache.set(type, result);
        return result;
    }

    // Normalizes any unevaluated applications found within a type. This is
    // used after alias specialization and call-site return-type substitution,
    // where type variables have become concrete.
    function normalize(type: Type, errorNode: ParseNode): Type {
        if (!containsApplication(type)) {
            return type;
        }

        const state = createState(errorNode);
        return evaluatePayload(type, state);
    }

    // Determines whether a class declares a TypeForm-returning
    // ``__class_getitem__`` while also declaring class type parameters, which
    // the proposal disallows.
    function isGenericTypeFunctionClass(classType: ClassType): boolean {
        if (classType.shared.typeParams.length === 0) {
            return false;
        }

        // The check runs during class construction, when analyzing
        // __class_getitem__ signatures would recurse. The declaration syntax
        // is sufficient to recognize the marker.
        if (ClassType.isPartiallyEvaluated(classType)) {
            return declaresTypeFormReturnSyntax(classType);
        }

        const member = lookUpClassMember(
            classType,
            '__class_getitem__',
            MemberAccessFlags.SkipInstanceMembers | MemberAccessFlags.SkipAttributeAccessOverride
        );
        if (!member) {
            return false;
        }

        const memberType = context.getTypeOfMember(member);
        const candidates = isFunction(memberType)
            ? [memberType]
            : isOverloaded(memberType)
            ? OverloadedType.getOverloads(memberType)
            : [];

        return candidates.some(
            (overload) => getTypeFormPayload(FunctionType.getEffectiveReturnType(overload)) !== undefined
        );
    }

    return {
        isTypeFunctionReference,
        hasTypeFormReturningClassGetItem,
        hasTypeFormReturnSyntax: declaresTypeFormReturnSyntax,
        isGenericTypeFunctionClass,
        evaluateSubscription,
        normalize,
        containsApplication,
    };
}
