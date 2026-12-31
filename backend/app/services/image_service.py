"""Bounded in-memory normalization, library operations and attachment validation."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass
from hashlib import sha256
from io import BytesIO
import warnings

import bleach
from fastapi import HTTPException, Request
from fastapi.responses import Response
from PIL import Image, ImageOps, UnidentifiedImageError, features
from sqlalchemy import delete, func, select
from sqlalchemy.orm import undefer
from sqlalchemy.orm.attributes import set_committed_value
from starlette.concurrency import run_in_threadpool

from ..common.exceptions import ConflictError, NotFoundError
from ..config import settings
from ..models.image import GameImage, QuestionImage
from ..models.game import Question
from ..schemas.images import QuestionMedia

_workers = asyncio.Semaphore(settings.IMAGE_WORKERS)


@dataclass(frozen=True)
class NormalizedImage:
    data: bytes
    width: int
    height: int
    sha256: str


def normalize(raw: bytes) -> NormalizedImage:
    if not raw:
        raise HTTPException(422, "Image is empty")
    if len(raw) > settings.IMAGE_UPLOAD_BYTES:
        raise HTTPException(413, "Image upload exceeds 5 MiB")
    if not features.check("webp"):
        raise HTTPException(503, "Image encoder unavailable; contact the administrator")
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(raw), formats=["JPEG", "PNG", "WEBP"]) as source:
                width, height = source.size
                if (
                    max(width, height) > settings.IMAGE_INPUT_EDGE
                    or width * height > settings.IMAGE_MAX_PIXELS
                ):
                    raise HTTPException(
                        413, "Image exceeds 16 megapixels or 8192 pixels per edge"
                    )
                if getattr(source, "n_frames", 1) != 1:
                    raise HTTPException(415, "Animated images are not supported")
                source.load()
                pixels = ImageOps.exif_transpose(source).convert("RGBA")
                pixels.thumbnail(
                    (settings.IMAGE_STORED_EDGE, settings.IMAGE_STORED_EDGE),
                    Image.Resampling.LANCZOS,
                )
                pixels.info.clear()
                output = BytesIO()
                pixels.save(output, format="WEBP", lossless=True, exact=True, method=4)
                data = output.getvalue()
                if len(data) > settings.IMAGE_STORED_BYTES:
                    raise HTTPException(
                        413, "Normalized image exceeds 2 MiB; choose a smaller image"
                    )
                return NormalizedImage(
                    data, pixels.width, pixels.height, sha256(data).hexdigest()
                )
    except HTTPException:
        raise
    except (Image.DecompressionBombError, Image.DecompressionBombWarning) as exc:
        raise HTTPException(413, "Image pixel limit exceeded") from exc
    except UnidentifiedImageError as exc:
        raise HTTPException(415, "Choose a JPEG, PNG, or static WebP image") from exc
    except (OSError, ValueError, SyntaxError) as exc:
        raise HTTPException(422, "Image could not be fully decoded or encoded") from exc


async def normalize_upload(raw: bytes) -> NormalizedImage:
    async with _workers:
        return await run_in_threadpool(normalize, raw)


async def read_body(request: Request, limit: int) -> bytes:
    declared = request.headers.get("content-length")
    if declared:
        try:
            size = int(declared)
        except ValueError as exc:
            raise HTTPException(400, "Invalid content length") from exc
        if size < 0 or size > limit:
            raise HTTPException(413, "Request exceeds the upload limit")
    result = bytearray()
    async for chunk in request.stream():
        if len(result) + len(chunk) > limit:
            raise HTTPException(413, "Request exceeds the upload limit")
        result.extend(chunk)
    return bytes(result)


async def read_bundle_request(request: Request) -> tuple[bytes, int]:
    """Keep legacy multipart fields without ever constructing a spooled UploadFile."""
    from python_multipart import MultipartParser
    from python_multipart.multipart import parse_options_header

    kind, options = parse_options_header(request.headers.get("content-type", ""))
    raw = await read_body(request, settings.IMAGE_BUNDLE_BYTES)
    if kind == b"application/json":
        course = request.query_params.get("course_id", "")
        content = raw
    elif kind == b"multipart/form-data" and b"boundary" in options:
        parts = {}
        headers = {}
        header_name = bytearray()
        header_value = bytearray()
        body = bytearray()
        ended = False
        part_count = 0

        def begin():
            nonlocal part_count
            part_count += 1
            if part_count > 2:
                raise HTTPException(422, "Import expects only course_id and file")
            headers.clear()
            body.clear()

        def header_field(data, start, end):
            header_name.extend(data[start:end])
            if len(header_name) > 1024:
                raise HTTPException(422, "Multipart header too large")

        def header_data(data, start, end):
            header_value.extend(data[start:end])
            if len(header_value) > 4096:
                raise HTTPException(422, "Multipart header too large")

        def header_end():
            if len(headers) >= 10:
                raise HTTPException(422, "Too many multipart headers")
            headers[bytes(header_name).lower()] = bytes(header_value)
            header_name.clear()
            header_value.clear()

        def part_data(data, start, end):
            body.extend(data[start:end])

        def part_end():
            _, params = parse_options_header(headers.get(b"content-disposition", b""))
            name = params.get(b"name")
            if name not in (b"course_id", b"file") or name in parts:
                raise HTTPException(422, "Import expects one course_id and one file")
            parts[name] = bytes(body)

        def finish():
            nonlocal ended
            ended = True

        try:
            parser = MultipartParser(
                options[b"boundary"],
                {
                    "on_part_begin": begin,
                    "on_header_field": header_field,
                    "on_header_value": header_data,
                    "on_header_end": header_end,
                    "on_part_data": part_data,
                    "on_part_end": part_end,
                    "on_end": finish,
                },
            )
            parser.write(raw)
            parser.finalize()
            if not ended or set(parts) != {b"course_id", b"file"}:
                raise ValueError("Incomplete import form")
            course, content = parts[b"course_id"].decode("ascii"), parts[b"file"]
        except (ValueError, UnicodeError) as exc:
            raise HTTPException(422, "Invalid multipart import") from exc
    else:
        raise HTTPException(415, "Use application/json or multipart/form-data")
    try:
        course_id = int(course)
        if course_id <= 0:
            raise ValueError()
    except (ValueError, TypeError) as exc:
        raise HTTPException(422, "A positive course_id is required") from exc
    return content, course_id


def metadata(image: GameImage) -> dict:
    return {
        "id": image.id,
        "displayName": image.display_name,
        "mimeType": image.mime_type,
        "width": image.width,
        "height": image.height,
        "byteSize": image.byte_size,
        "createdAt": image.created_at,
    }


async def insert_image(
    db, game_id: int, normalized: NormalizedImage, display_name: str
) -> tuple[GameImage, bool]:
    """Caller owns the game lock and has checked editability/authorization."""
    existing = await db.scalar(
        select(GameImage)
        .where(GameImage.game_id == game_id, GameImage.sha256 == normalized.sha256)
        .with_for_update()
    )
    if existing:
        return existing, False
    sizes = list(
        await db.scalars(
            select(GameImage.byte_size)
            .where(GameImage.game_id == game_id)
            .with_for_update()
        )
    )
    count, size = len(sizes), sum(sizes)
    if (
        count >= settings.IMAGE_GAME_COUNT
        or size + len(normalized.data) > settings.IMAGE_GAME_BYTES
    ):
        raise HTTPException(
            413, "Game image quota exceeded (100 images / 20 MiB); delete unused images"
        )
    name = bleach.clean(display_name, tags=[], strip=True).strip()[:255] or "Image"
    image = GameImage(
        game_id=game_id,
        display_name=name,
        mime_type="image/webp",
        width=normalized.width,
        height=normalized.height,
        byte_size=len(normalized.data),
        sha256=normalized.sha256,
        data=normalized.data,
    )
    db.add(image)
    await db.flush()
    await db.refresh(image, ["created_at"])
    return image, True


async def library(db, game_id: int, offset: int, limit: int) -> dict:
    images = list(
        await db.scalars(
            select(GameImage)
            .where(GameImage.game_id == game_id)
            .order_by(GameImage.created_at, GameImage.id)
            .offset(offset)
            .limit(limit)
        )
    )
    usage = {}
    if images:
        rows = await db.execute(
            select(QuestionImage, Question.order_index)
            .join(Question)
            .where(QuestionImage.image_id.in_([image.id for image in images]))
        )
        for binding, index in rows:
            usage.setdefault(binding.image_id, []).append(
                {
                    "questionId": binding.question_id,
                    "questionNumber": index + 1,
                    "slot": binding.slot,
                }
            )
    return {
        "items": [
            {**metadata(image), "usage": usage.get(image.id, [])} for image in images
        ],
        "total": await db.scalar(
            select(func.count())
            .select_from(GameImage)
            .where(GameImage.game_id == game_id)
        ),
    }


async def content(db, game_id: int, image_id: str) -> Response:
    image = await db.scalar(
        select(GameImage)
        .where(GameImage.game_id == game_id, GameImage.id == image_id)
        .options(undefer(GameImage.data))
    )
    if not image:
        raise NotFoundError("Image not found")
    return Response(
        image.data,
        media_type="image/webp",
        headers={
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
        },
    )


async def delete_image(db, game_id: int, image_id: str) -> None:
    image = await db.scalar(
        select(GameImage)
        .where(GameImage.game_id == game_id, GameImage.id == image_id)
        .with_for_update()
    )
    if not image:
        raise NotFoundError("Image not found")
    usage = list(
        await db.scalars(
            select(QuestionImage.question_id)
            .where(QuestionImage.image_id == image_id)
            .with_for_update()
        )
    )
    if usage:
        raise ConflictError(
            f"Image is used by questions {', '.join(map(str, sorted(set(usage))))}; remove its attachments first"
        )
    await db.delete(image)
    await db.flush()


def author_media(question: Question) -> QuestionMedia:
    fields = {}
    for binding in question.image_bindings:
        value = {"imageId": binding.image_id, "alt": binding.alt}
        if binding.slot.startswith("option:"):
            value["showText"] = binding.show_text
            fields.setdefault("options", {})[binding.slot[7:]] = value
        else:
            fields[binding.slot] = value
    return QuestionMedia.model_validate(fields)


async def validate_media(
    db, game_id: int, media: QuestionMedia, question_type: str, config: dict
):
    try:
        media.validate_slots(question_type, config)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
    ids = {binding.imageId for binding in media.bindings().values()}
    images = (
        list(
            await db.scalars(
                select(GameImage)
                .where(GameImage.game_id == game_id, GameImage.id.in_(ids))
                .with_for_update()
            )
        )
        if ids
        else []
    )
    if {image.id for image in images} != ids:
        raise HTTPException(
            422, "Every attachment must reference an image in this game"
        )
    if sum(image.byte_size for image in images) > settings.IMAGE_QUESTION_BYTES:
        raise HTTPException(413, "Question images exceed 6 MiB")


async def replace_bindings(db, question: Question, media: QuestionMedia):
    await db.execute(
        delete(QuestionImage).where(QuestionImage.question_id == question.id)
    )
    for slot, binding in media.bindings().items():
        db.add(
            QuestionImage(
                question_id=question.id,
                slot=slot,
                image_id=binding.imageId,
                alt=binding.alt,
                show_text=getattr(binding, "showText", True),
            )
        )
    await db.flush()
    await load_current_bindings(db, [question])


async def load_current_bindings(db, questions):
    """Locked writers must not reuse selectin relationships from an older RR snapshot."""
    if not questions:
        return
    by_id = {q.id: [] for q in questions}
    rows = await db.scalars(
        select(QuestionImage)
        .where(QuestionImage.question_id.in_(by_id))
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    for binding in rows:
        by_id[binding.question_id].append(binding)
    for question in questions:
        set_committed_value(question, "image_bindings", by_id[question.id])
