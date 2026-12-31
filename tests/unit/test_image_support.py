"""T8 decoder, contract and in-memory transport boundaries."""

import io
import base64
import json

import httpx
import pytest
from fastapi import HTTPException
from PIL import Image, PngImagePlugin
from pydantic import ValidationError
from starlette.requests import Request

from app.config import settings
from app.schemas.admin import QuestionCreate, QuestionUpdate
from app.schemas.images import QuestionMedia
from app.services.image_service import normalize, read_body, read_bundle_request
from app.services import authoring_service


def picture(fmt="PNG", size=(80, 60), color=(200, 30, 40, 120), **kwargs):
    output = io.BytesIO()
    image = Image.new("RGBA", size, color)
    if fmt == "JPEG":
        image = image.convert("RGB")
    image.save(output, format=fmt, **kwargs)
    return output.getvalue()


@pytest.mark.parametrize("fmt", ["PNG", "JPEG", "WEBP"])
def test_allowed_inputs_normalize_to_metadata_free_webp(fmt):
    result = normalize(picture(fmt))
    image = Image.open(io.BytesIO(result.data))
    assert image.format == "WEBP"
    assert image.size == (80, 60)
    assert not image.getexif()
    assert "icc_profile" not in image.info
    assert len(result.sha256) == 64


def test_alpha_metadata_and_pixel_roundtrip():
    info = PngImagePlugin.PngInfo()
    info.add_text("Description", "private image metadata")
    first = normalize(picture(pnginfo=info))
    second = normalize(first.data)
    a, b = [
        Image.open(io.BytesIO(result.data)).convert("RGBA")
        for result in (first, second)
    ]
    assert a.getpixel((10, 10)) == (200, 30, 40, 120)
    assert a.tobytes() == b.tobytes()
    assert b"private image metadata" not in first.data


def test_orientation_and_resize():
    exif = Image.Exif()
    exif[274] = 6
    result = normalize(picture("JPEG", size=(2400, 1200), exif=exif))
    assert (result.width, result.height) == (1024, 2048)


@pytest.mark.parametrize(
    "raw,code",
    [
        (b"", 422),
        (b"<svg></svg>", 415),
        (b"bad jpeg", 415),
        (picture("GIF"), 415),
        (picture()[:60], 422),
    ],
)
def test_reject_invalid_images(raw, code):
    with pytest.raises(HTTPException) as caught:
        normalize(raw)
    assert caught.value.status_code == code


def test_animation_is_rejected():
    output = io.BytesIO()
    frames = [Image.new("RGB", (12, 12), color) for color in ("red", "blue")]
    frames[0].save(
        output, format="WEBP", save_all=True, append_images=frames[1:], duration=100
    )
    with pytest.raises(HTTPException) as caught:
        normalize(output.getvalue())
    assert caught.value.status_code == 415


def test_raw_and_stored_boundaries(monkeypatch):
    raw = picture()
    monkeypatch.setattr(settings, "IMAGE_UPLOAD_BYTES", len(raw))
    result = normalize(raw)
    monkeypatch.setattr(settings, "IMAGE_UPLOAD_BYTES", len(raw) - 1)
    with pytest.raises(HTTPException):
        normalize(raw)
    monkeypatch.setattr(settings, "IMAGE_UPLOAD_BYTES", len(raw))
    monkeypatch.setattr(settings, "IMAGE_STORED_BYTES", len(result.data))
    normalize(raw)
    monkeypatch.setattr(settings, "IMAGE_STORED_BYTES", len(result.data) - 1)
    with pytest.raises(HTTPException):
        normalize(raw)


def test_pixel_and_edge_boundaries(monkeypatch):
    raw = picture(size=(100, 100))
    monkeypatch.setattr(settings, "IMAGE_MAX_PIXELS", 10000)
    monkeypatch.setattr(settings, "IMAGE_INPUT_EDGE", 100)
    normalize(raw)
    monkeypatch.setattr(settings, "IMAGE_MAX_PIXELS", 9999)
    with pytest.raises(HTTPException):
        normalize(raw)
    monkeypatch.setattr(settings, "IMAGE_MAX_PIXELS", 20000)
    with pytest.raises(HTTPException):
        normalize(picture(size=(101, 100)))


@pytest.mark.parametrize(
    "media",
    [
        None,
        {"unknown": {}},
        {"prompt": None},
        {"prompt": {"imageId": "a", "alt": " "}},
        {"prompt": {"imageId": "a", "alt": "a", "showText": False}},
        {"options": {"01": {"imageId": "a", "alt": "a"}}},
        {"options": {"0": {"imageId": "a", "alt": "a", "showText": "false"}}},
    ],
)
def test_strict_media_contract(media):
    with pytest.raises(ValidationError):
        QuestionMedia.model_validate(media)


def test_omitted_empty_and_null_media_are_distinct():
    assert "media" not in QuestionUpdate().model_fields_set
    assert "media" in QuestionUpdate(media={}).model_fields_set
    with pytest.raises(ValidationError):
        QuestionUpdate(media=None)


def test_slot_type_and_option_label_validation():
    media = QuestionMedia.model_validate(
        {"options": {"1": {"imageId": "a", "alt": "A diagram", "showText": False}}}
    )
    media.validate_slots("multiple_choice", {"options": ["A", "B"]})
    for kind, config in (
        ("ranking", {"items": ["A", "B"]}),
        ("multi_select", {"options": ["A"]}),
        ("multiple_choice", {"options": ["A", " "]}),
    ):
        with pytest.raises(ValueError):
            media.validate_slots(kind, config)
    with pytest.raises(ValidationError):
        QuestionCreate(
            type="true_false",
            prompt="A?",
            grading_type="COMPLETENESS",
            media={"canvas": {"imageId": "a", "alt": "a"}},
        )


def request_for(body, content_type="application/json", query=b"course_id=5"):
    chunks = [body[: len(body) // 2], body[len(body) // 2 :]]

    async def receive():
        return {
            "type": "http.request",
            "body": chunks.pop(0),
            "more_body": bool(chunks),
        }

    return Request(
        {
            "type": "http",
            "method": "POST",
            "path": "/",
            "headers": [(b"content-type", content_type.encode())],
            "query_string": query,
        },
        receive,
    )


@pytest.mark.asyncio
async def test_chunked_body_limit_without_content_length():
    assert await read_body(request_for(b"1234"), 4) == b"1234"
    with pytest.raises(HTTPException) as caught:
        await read_body(request_for(b"12345"), 4)
    assert caught.value.status_code == 413


@pytest.mark.asyncio
async def test_raw_and_legacy_multipart_import_transport():
    raw = b'{"format":"buzzer/game"}'
    assert await read_bundle_request(request_for(raw)) == (raw, 5)
    outgoing = httpx.Request(
        "POST",
        "http://test/",
        data={"course_id": "5"},
        files={"file": ("game.json", raw, "application/json")},
    )
    body = outgoing.read()
    assert await read_bundle_request(
        request_for(body, outgoing.headers["content-type"])
    ) == (raw, 5)
    with pytest.raises(HTTPException):
        await read_bundle_request(
            request_for(body[:-20], outgoing.headers["content-type"])
        )


@pytest.mark.asyncio
async def test_bundle_stops_decoding_when_stored_quota_is_exceeded(monkeypatch):
    decoded = []
    normalized = normalize(picture())
    monkeypatch.setattr(settings, "IMAGE_GAME_BYTES", len(normalized.data) - 1)

    async def decode(raw):
        decoded.append(raw)
        return normalized

    monkeypatch.setattr(authoring_service.image_service, "normalize_upload", decode)
    bundle = {
        "format": "buzzer/game",
        "version": 2,
        "game": {"title": "Quota"},
        "questions": [],
        "images": [
            {
                "id": str(i),
                "mimeType": "image/webp",
                "dataBase64": base64.b64encode(normalized.data).decode(),
            }
            for i in range(3)
        ],
    }
    with pytest.raises(HTTPException) as error:
        await authoring_service.import_game(None, json.dumps(bundle).encode(), 1)
    assert error.value.status_code == 413
    assert len(decoded) == 1
