"""Strict authoring input; descriptors are assembled from trusted image metadata."""

import re

from pydantic import BaseModel, ConfigDict, Field, StrictBool, field_validator


class ImageAttachment(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    imageId: str = Field(min_length=1, max_length=100)
    alt: str = Field(min_length=1, max_length=300)

    @field_validator("alt")
    @classmethod
    def trim_alt(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Image alternative text must not be empty")
        return value


class OptionImageAttachment(ImageAttachment):
    showText: StrictBool = True


class QuestionMedia(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    prompt: ImageAttachment | None = None
    canvas: ImageAttachment | None = None
    options: dict[str, OptionImageAttachment] = Field(default_factory=dict)

    @field_validator("prompt", "canvas", "options", mode="before")
    @classmethod
    def reject_null(cls, value):
        if value is None:
            raise ValueError("Omit unused media fields instead of null")
        return value

    @field_validator("options")
    @classmethod
    def canonical_indices(cls, value):
        if any(not re.fullmatch(r"0|[1-9][0-9]{0,8}", key) for key in value):
            raise ValueError("Option image keys must be canonical nonnegative indices")
        return value

    def bindings(self) -> dict[str, ImageAttachment]:
        result = {
            name: getattr(self, name)
            for name in ("prompt", "canvas")
            if getattr(self, name)
        }
        result.update({f"option:{key}": value for key, value in self.options.items()})
        return result

    def validate_slots(self, question_type: str, config: dict) -> None:
        if self.canvas and question_type != "map_selection":
            raise ValueError("Canvas images require map_selection")
        if self.options and question_type not in ("multiple_choice", "multi_select"):
            raise ValueError("Option images require multiple choice or multi-select")
        options = config.get("options", [])
        for key in self.options:
            index = int(key)
            if (
                index >= len(options)
                or not isinstance(options[index], str)
                or not options[index].strip()
            ):
                raise ValueError(
                    "Each image option needs an existing nonempty text label"
                )
