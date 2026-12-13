# Type function evaluation (declarative type functions proposal).
# This sample requires Python 3.16; the test harness sets the target version.

from typing import (
    Any,
    Callable,
    Literal,
    Never,
    Protocol,
    TypeForm,
    TypeFormTuple,
    assert_type,
    cast,
    overload,
)


class TypeFunction(Protocol):
    @classmethod
    def __class_getitem__(cls, args: Any) -> TypeForm[Any]: ...


class ToList:
    @classmethod
    def __class_getitem__[T](cls, args: TypeForm[T]) -> TypeForm[list[T]]:
        return list[T]


class Foreach:
    @overload
    @classmethod
    def __class_getitem__[Func: TypeFunction, First, *Rest](
        cls, args: TypeFormTuple[Func, First, *Rest]
    ) -> TypeForm[tuple[Func[First], *Foreach[Func, *Rest]]]: ...

    @overload
    @classmethod
    def __class_getitem__[Func: TypeFunction](cls, args: TypeForm[Func]) -> TypeForm[tuple[()]]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


type Lists[*Ts] = Foreach[ToList, *Ts]

assert_type(cast(ToList[int], None), list[int])
assert_type(cast(ToList[tuple[int, str]], None), list[tuple[int, str]])
assert_type(cast(Foreach[ToList, int, str], None), tuple[list[int], list[str]])
assert_type(cast(Foreach[ToList, int, str, bytes], None), tuple[list[int], list[str], list[bytes]])
assert_type(cast(Foreach[ToList], None), tuple[()])
assert_type(cast(Lists[int, str], None), tuple[list[int], list[str]])

assert_type(cast(list[ToList[int]], None), list[list[int]])
assert_type(cast(tuple[*Foreach[ToList, int, str]], None), tuple[list[int], list[str]])


class Head:
    @overload
    @classmethod
    def __class_getitem__[T, *Rest](cls, args: TypeFormTuple[T, *Rest]) -> TypeForm[T]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


class AtZero:
    @overload
    @classmethod
    def __class_getitem__[T, *Rest](
        cls, args: TypeFormTuple[Literal[0], T, *Rest]
    ) -> TypeForm[T]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


class FirstOf:
    @overload
    @classmethod
    def __class_getitem__[T, *Rest](
        cls, args: TypeForm[tuple[T, *Rest]]
    ) -> TypeForm[T]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


class LastOf:
    @overload
    @classmethod
    def __class_getitem__[T, *Rest](
        cls, args: TypeForm[tuple[*Rest, T]]
    ) -> TypeForm[T]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


class Box[*Ts]: ...


class FirstBox:
    @overload
    @classmethod
    def __class_getitem__[T, *Rest](
        cls, args: TypeForm[Box[T, *Rest]]
    ) -> TypeForm[T]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


type Triple = tuple[int, str, bytes]
type TripleAlias = Triple
type NestedTriple = tuple[int, *Triple]
type Pair[A, B] = tuple[A, B]
type PairAlias[T] = Pair[T, str]
type Homogeneous = tuple[int, ...]
type Boxed = Box[int, str, bytes]

# Nested tuple patterns can capture a variadic tail of the tuple type.
assert_type(cast(FirstOf[Triple], None), int)
assert_type(cast(FirstOf[TripleAlias], None), int)
assert_type(cast(FirstOf[NestedTriple], None), int)
assert_type(cast(LastOf[Triple], None), bytes)
assert_type(cast(LastOf[TripleAlias], None), bytes)
assert_type(cast(LastOf[NestedTriple], None), bytes)

# Generic class type arguments use the same variadic sequence matcher.
assert_type(cast(FirstBox[Boxed], None), int)

# An unpacked fixed-length tuple alias contributes one argument per item.
assert_type(cast(Head[*Triple], None), int)
assert_type(cast(AtZero[Literal[0], *Triple], None), int)
assert_type(cast(AtZero[Literal[0], *tuple[int, str, bytes]], None), int)
assert_type(cast(AtZero[Literal[0], *TripleAlias], None), int)
assert_type(cast(AtZero[Literal[0], *NestedTriple], None), int)
assert_type(cast(AtZero[Literal[0], *Pair[int, str]], None), int)
assert_type(cast(AtZero[Literal[0], *PairAlias[int]], None), int)
assert_type(cast(AtZero[Literal[0], *Triple, *Triple], None), int)
assert_type(cast(Head[*TripleAlias], None), int)
assert_type(cast(Head[*NestedTriple], None), int)
assert_type(cast(Foreach[ToList, *Triple], None), tuple[list[int], list[str], list[bytes]])
assert_type(cast(Lists[*Triple], None), tuple[list[int], list[str], list[bytes]])
assert_type(cast(ToList[*tuple[int]], None), list[int])

# An unbounded tuple cannot be expanded eagerly; the application stays opaque.
assert_type(cast(Head[*Homogeneous], None), Head[*Homogeneous])
assert_type(cast(AtZero[Literal[0], *Homogeneous], None), AtZero[Literal[0], *Homogeneous])


def open_spread[*Ts](value: AtZero[Literal[0], *Ts]) -> None:
    assert_type(value, AtZero[Literal[0], *Ts])


def bound_spread[T: tuple[int, str]](value: AtZero[Literal[0], *T]) -> None:
    assert_type(value, AtZero[Literal[0], *T])


class ToUnion:
    @classmethod
    def __class_getitem__[T1, T2](cls, args: TypeFormTuple[T1, T2]) -> TypeForm[T1 | T2]:
        raise NotImplementedError


class Fold:
    @overload
    @classmethod
    def __class_getitem__[Func: TypeFunction, First, Second, *Rest](
        cls, args: TypeFormTuple[Func, First, Second, *Rest]
    ) -> TypeForm[Fold[Func, Func[First, Second], *Rest]]: ...

    @overload
    @classmethod
    def __class_getitem__[Func: TypeFunction, Last](
        cls, args: TypeFormTuple[Func, Last]
    ) -> TypeForm[Last]: ...

    @overload
    @classmethod
    def __class_getitem__[Func: TypeFunction](cls, args: TypeForm[Func]) -> TypeForm[Never]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


type Unions[*Ts] = Fold[ToUnion, *Ts]

assert_type(cast(Fold[ToUnion, int, str], None), int | str)
assert_type(cast(Fold[ToUnion, int, str, bytes], None), int | str | bytes)
assert_type(cast(Fold[ToUnion, *Triple], None), int | str | bytes)
assert_type(cast(Unions[*Triple], None), int | str | bytes)
assert_type(cast(Unions[int, str], None), int | str)
assert_type(cast(Unions[int], None), int)
assert_type(cast(Fold[ToUnion], None), Never)


class Zero: ...


class Succ[N]: ...


class Add:
    @overload
    @classmethod
    def __class_getitem__[M](cls, args: TypeFormTuple[Zero, M]) -> TypeForm[M]: ...

    @overload
    @classmethod
    def __class_getitem__[N, M](cls, args: TypeFormTuple[Succ[N], M]) -> TypeForm[Succ[Add[N, M]]]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


assert_type(cast(Add[Zero, Zero], None), Zero)
assert_type(cast(Add[Zero, Succ[Succ[Zero]]], None), Succ[Succ[Zero]])
assert_type(cast(Add[Succ[Succ[Zero]], Zero], None), Succ[Succ[Zero]])
assert_type(cast(Add[Succ[Succ[Zero]], Succ[Succ[Succ[Zero]]]], None), Succ[Succ[Succ[Succ[Succ[Zero]]]]])


class IsZero:
    @overload
    @classmethod
    def __class_getitem__(cls, args: TypeForm[Zero]) -> TypeForm[Literal[True]]: ...

    @overload
    @classmethod
    def __class_getitem__[N](cls, args: TypeForm[Succ[N]]) -> TypeForm[Literal[False]]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


class If:
    @overload
    @classmethod
    def __class_getitem__[A, B](cls, args: TypeFormTuple[Literal[True], A, B]) -> TypeForm[A]: ...

    @overload
    @classmethod
    def __class_getitem__[A, B](cls, args: TypeFormTuple[Literal[False], A, B]) -> TypeForm[B]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


assert_type(cast(If[IsZero[Zero], int, str], None), int)
assert_type(cast(If[IsZero[Succ[Zero]], int, str], None), str)


def choose[T, *Ts](value: T, *values: *Ts) -> Unions[T, *Ts]:
    raise NotImplementedError


assert_type(choose(1), int)
assert_type(choose(1, 2), int)
assert_type(choose(1, "s"), int | str)
assert_type(choose(1, 2, "s"), int | str)


def spread[*Ts](xs: tuple[*Ts]) -> Unions[*Ts]:
    raise NotImplementedError


assert_type(spread((1,)), int)
assert_type(spread((1, "s")), int | str)


class Compose:
    @classmethod
    def __class_getitem__[**P, R1, R2](
        cls, args: TypeFormTuple[Callable[P, R1], Callable[[R1], R2]]
    ) -> TypeForm[Callable[P, R2]]:
        raise NotImplementedError


def int_to_str(value: int) -> str: ...
def str_to_bytes(value: str) -> bytes: ...


type Composed = Compose[Callable[[int], str], Callable[[str], bytes]]


def compose_concrete() -> Composed:
    raise NotImplementedError


assert_type(compose_concrete(), Callable[[int], bytes])


def compose[T1, T2](f: T1, g: T2) -> Compose[T1, T2]:
    raise NotImplementedError


composed: Callable[[int], bytes] = compose(int_to_str, str_to_bytes)


# Curry is recursive: the first overload peels off one positional parameter
# and the second terminates at an empty parameter list, so any arity works.
class Curry:
    @overload
    @classmethod
    def __class_getitem__[First, *Rest, Ret](
        cls, args: TypeForm[Callable[[First, *Rest], Ret]]
    ) -> TypeForm[Callable[[First], Curry[Callable[[*Rest], Ret]]]]: ...

    @overload
    @classmethod
    def __class_getitem__[Ret](cls, args: TypeForm[Callable[[], Ret]]) -> TypeForm[Ret]: ...

    @classmethod
    def __class_getitem__(cls, args: Any) -> Any:
        raise NotImplementedError


assert_type(
    cast(Curry[Callable[[int, str, bytes], bool]], None),
    Callable[[int], Callable[[str], Callable[[bytes], bool]]],
)


def curry[**P, R](fn: Callable[P, R]) -> Curry[Callable[P, R]]:
    raise NotImplementedError


def int_to_bool(value: int) -> bool: ...
def format3(a: int, b: str, c: bytes) -> bool: ...
def format4(a: int, b: str, c: bytes, d: float) -> bool: ...


assert_type(curry(int_to_bool), Callable[[int], bool])
assert_type(curry(int_to_str), Callable[[int], str])
assert_type(
    curry(format3), Callable[[int], Callable[[str], Callable[[bytes], bool]]]
)
assert_type(
    curry(format4),
    Callable[[int], Callable[[str], Callable[[bytes], Callable[[float], bool]]]],
)
