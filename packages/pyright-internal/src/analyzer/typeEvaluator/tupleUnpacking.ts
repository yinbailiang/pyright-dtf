/*
 * tupleUnpacking.ts
 * Copyright (c) Microsoft Corporation.
 * Licensed under the MIT license.
 */

import {
    ClassType,
    isClass,
    isClassInstance,
    isInstantiableClass,
    isParamSpec,
    isTypeVar,
    isTypeVarTuple,
    Type,
    TypeVarType,
} from '../types';
import { isTupleClass } from '../typeUtils';
import { isTypeFunctionApplicationType } from './typeFunctionEvaluation';

export function applyUnpackToTupleLike(type: Type): Type | undefined {
    if (isTypeVarTuple(type)) {
        if (!type.priv.isUnpacked) {
            return TypeVarType.cloneForUnpacked(type);
        }

        return undefined;
    }

    if (isParamSpec(type)) {
        return undefined;
    }

    // Is this a TypeVar that has a tuple upper bound?
    if (isTypeVar(type)) {
        const upperBound = type.shared.boundType;

        if (upperBound && isClassInstance(upperBound) && isTupleClass(upperBound)) {
            return TypeVarType.cloneForUnpacked(type);
        }

        return undefined;
    }

    // An unevaluated type function application is tuple-like: it may evaluate
    // to a tuple once its arguments become concrete, and results templates
    // such as ``tuple[A, *Foreach[...]]`` rely on this.
    if (isClass(type) && isTypeFunctionApplicationType(type)) {
        return ClassType.cloneForUnpacked(type);
    }

    if (isInstantiableClass(type) && !type.priv.includeSubclasses) {
        if (isTupleClass(type)) {
            return ClassType.cloneForUnpacked(type);
        }
    }

    return undefined;
}
