# Error cases for declarative type functions.

from typing import Any, TypeForm


class ToList:
    @classmethod
    def __class_getitem__[T](cls, args: TypeForm[T]) -> TypeForm[list[T]]:
        raise NotImplementedError


# No __class_getitem__ overload accepts two arguments.
bad1: ToList[int, str]


# A type function class must not declare class type parameters.
class Bad[T]:
    @classmethod
    def __class_getitem__[U](cls, args: TypeForm[U]) -> TypeForm[list[U]]:
        raise NotImplementedError


# Evaluation that does not terminate is bounded by the step limit.
class Loop:
    @classmethod
    def __class_getitem__[T](cls, args: TypeForm[T]) -> TypeForm[Loop[T]]:
        raise NotImplementedError


bad2: Loop[int]
