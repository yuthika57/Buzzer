import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError } from "../../lib/api";
import type { GameImage, ImageLibraryResponse } from "../../types/management";
import ImagePreview, { imageError } from "./ImagePreview";

const PAGE_SIZE = 25;
export function imageSize(bytes: number) {
  return bytes < 1024 * 1024
    ? `${Math.ceil(bytes / 1024)} KiB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

export default function ImageLibrary({
  gameId,
  readOnly,
  onClose,
  onSelect,
  onMutationError,
}: {
  gameId: number;
  readOnly: boolean;
  onClose: () => void;
  onSelect?: (image: GameImage) => void;
  onMutationError: (error: unknown) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [images, setImages] = useState<GameImage[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [denied, setDenied] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [unused, setUnused] = useState(false);
  const [page, setPage] = useState(0);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const alive = useRef(false);
  const locked = readOnly || denied;
  useEffect(() => {
    alive.current = true;
    const opener = document.activeElement as HTMLElement | null;
    dialog.current?.showModal();
    return () => {
      alive.current = false;
      dialog.current?.close();
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  useEffect(() => {
    let current = true;
    setLoading(true);
    // The server enforces at most 100 assets/game. Fetch metadata only, then page
    // locally so the Unused filter covers the entire library, not just one page.
    void api
      .get<ImageLibraryResponse>(
        `/host/games/${gameId}/images?offset=0&limit=100`,
      )
      .then((data) => {
        if (current) {
          setImages(data.items);
          setLoading(false);
        }
      })
      .catch((err) => {
        if (current) {
          setError(imageError(err));
          setImages([]);
          setLoading(false);
          if (err instanceof ApiError && [401, 403].includes(err.status))
            setDenied(true);
        }
      });
    return () => {
      current = false;
    };
  }, [gameId, reload]);
  async function upload(file?: File) {
    if (!file || locked || busy) return;
    setError("");
    setNotice("");
    if (file.size > 5 * 1024 * 1024) {
      setError("Choose an image no larger than 5 MiB.");
      return;
    }
    if (!file.size) {
      setError("The selected image is empty.");
      return;
    }
    setBusy(true);
    try {
      const image = await api.postBytes<GameImage>(
        `/host/games/${gameId}/images?display_name=${encodeURIComponent(file.name.slice(0, 255))}`,
        file,
      );
      if (!alive.current) return;
      setPreviewId(image.id);
      setUnused(false);
      setPage(0);
      setReload((n) => n + 1);
      setNotice(
        "Image ready to use. Cancelling a question keeps its uploads in this library.",
      );
      if (onSelect) onSelect(image);
    } catch (err) {
      if (alive.current) {
        setError(imageError(err));
        onMutationError(err);
        if (err instanceof ApiError && [401, 403].includes(err.status))
          setDenied(true);
      }
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  async function remove(image: GameImage) {
    if (locked || busy || image.usage.length) return;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await api.delete(
        `/host/games/${gameId}/images/${encodeURIComponent(image.id)}`,
      );
      if (!alive.current) return;
      setImages((previous) => previous.filter((item) => item.id !== image.id));
      setPreviewId(null);
      setNotice(`Deleted ${image.displayName}.`);
    } catch (err) {
      if (alive.current) {
        setError(imageError(err));
        setReload((n) => n + 1);
        onMutationError(err);
        if (err instanceof ApiError && [401, 403].includes(err.status))
          setDenied(true);
      }
    } finally {
      if (alive.current) {
        setDeleteId(null);
        setBusy(false);
      }
    }
  }
  const filtered = images.filter((image) => !unused || !image.usage.length);
  const lastPage = Math.max(0, Math.ceil(filtered.length / PAGE_SIZE) - 1);
  const shownPage = Math.min(page, lastPage);
  // Keep Close reachable even when the owning question's fieldset becomes locked.
  return createPortal(
    <dialog
      ref={dialog}
      className="media-ui media-dialog"
      aria-labelledby={titleId}
      onKeyDown={(event) => {
        if (event.key !== "Tab") return;
        const controls = [
          ...event.currentTarget.querySelectorAll<HTMLElement>(
            'button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), a[href], [tabindex="0"]',
          ),
        ];
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last?.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first?.focus();
        }
      }}
      onCancel={(event) => {
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="media-toolbar">
        <h2 id={titleId}>{onSelect ? "Choose an image" : "Game images"}</h2>
        <button type="button" autoFocus disabled={busy} onClick={onClose}>
          Close image library
        </button>
      </div>
      <p>
        JPEG, PNG or static WebP · up to 5 MiB, 16 megapixels and 8192 pixels
        per edge. Images are resized to at most 2048 pixels and stored as
        lossless WebP (up to 2 MiB each).
      </p>
      <p>
        Library limit: 100 images / 20 MiB. Unused uploads count toward this
        limit.
      </p>
      {locked && (
        <p role="status">
          Images are read-only while the game is played, archived, live, or your
          access is unavailable.
        </p>
      )}
      <label className="media-upload">
        Upload image
        <input
          type="file"
          accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
          disabled={locked || busy || loading}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            void upload(file);
          }}
        />
      </label>
      {busy && <p role="status">Saving image changes…</p>}
      {error && (
        <p role="alert" className="media-error">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      <div className="media-toolbar">
        <label>
          <input
            type="checkbox"
            checked={unused}
            onChange={(e) => {
              setUnused(e.target.checked);
              setPage(0);
            }}
          />{" "}
          Unused only
        </label>
        <button
          type="button"
          disabled={loading || busy}
          onClick={() => {
            setError("");
            setDenied(false);
            setReload((n) => n + 1);
          }}
        >
          Refresh images
        </button>
        <span>
          {images.length} images ·{" "}
          {imageSize(images.reduce((sum, image) => sum + image.byteSize, 0))}
        </span>
      </div>
      {loading ? (
        <p role="status">Loading image library…</p>
      ) : (
        <>
          {!filtered.length && (
            <p>
              {unused
                ? "No unused images."
                : "No images yet. Upload one to get started."}
            </p>
          )}
          <ul className="media-library-list">
            {filtered
              .slice(shownPage * PAGE_SIZE, (shownPage + 1) * PAGE_SIZE)
              .map((image) => (
                <li key={image.id}>
                  <h3>{image.displayName}</h3>
                  <p>
                    {image.width} × {image.height} · {imageSize(image.byteSize)}
                  </p>
                  {image.usage.length ? (
                    <ul aria-label={`Usage of ${image.displayName}`}>
                      {image.usage.map((use) => (
                        <li key={`${use.questionId}:${use.slot}`}>
                          Question {use.questionNumber} ·{" "}
                          {use.slot.startsWith("option:")
                            ? `Option ${Number(use.slot.slice(7)) + 1}`
                            : use.slot}
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>Unused</p>
                  )}
                  <div className="media-toolbar">
                    <button
                      type="button"
                      aria-expanded={previewId === image.id}
                      onClick={() =>
                        setPreviewId(previewId === image.id ? null : image.id)
                      }
                    >
                      {previewId === image.id ? "Hide preview" : "Preview"}{" "}
                      {image.displayName}
                    </button>
                    {onSelect && (
                      <button
                        type="button"
                        className="media-primary"
                        disabled={locked || busy}
                        onClick={() => onSelect(image)}
                      >
                        Choose {image.displayName}
                      </button>
                    )}
                    <button
                      type="button"
                      disabled={locked || busy || !!image.usage.length}
                      onClick={() => setDeleteId(image.id)}
                    >
                      Delete {image.displayName}
                    </button>
                  </div>
                  {previewId === image.id && (
                    <ImagePreview
                      gameId={gameId}
                      imageId={image.id}
                      alt={image.displayName}
                      width={image.width}
                      height={image.height}
                    />
                  )}
                  {deleteId === image.id && (
                    <div role="group" aria-label="Confirm image deletion">
                      <p>
                        Permanently delete {image.displayName} from this game?
                      </p>
                      <div className="media-toolbar">
                        <button
                          type="button"
                          className="media-destructive"
                          disabled={locked || busy}
                          onClick={() => void remove(image)}
                        >
                          Delete image permanently
                        </button>
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setDeleteId(null)}
                        >
                          Keep image
                        </button>
                      </div>
                    </div>
                  )}
                </li>
              ))}
          </ul>
          {lastPage > 0 && (
            <nav className="media-toolbar" aria-label="Image library pages">
              <button
                type="button"
                disabled={shownPage === 0}
                onClick={() => setPage(shownPage - 1)}
              >
                Previous images
              </button>
              <span>
                Page {shownPage + 1} of {lastPage + 1}
              </span>
              <button
                type="button"
                disabled={shownPage === lastPage}
                onClick={() => setPage(shownPage + 1)}
              >
                Next images
              </button>
            </nav>
          )}
        </>
      )}
    </dialog>,
    document.body,
  );
}
