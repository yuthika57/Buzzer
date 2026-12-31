import { useId, useState } from "react";
import type {
  ImageAttachment,
  OptionImageAttachment,
  QuestionMedia,
} from "../../../../shared/media";
import ImageLibrary from "./ImageLibrary";
import ImagePreview from "./ImagePreview";

export default function ImagePicker({
  gameId,
  label,
  value,
  option = false,
  disabled,
  canPreview = true,
  onChange,
  onMutationError,
}: {
  gameId: number;
  label: string;
  value?: ImageAttachment | OptionImageAttachment;
  option?: boolean;
  disabled: boolean;
  canPreview?: boolean;
  onChange: (value: OptionImageAttachment | undefined) => void;
  onMutationError: (error: unknown) => void;
}) {
  const [open, setOpen] = useState(false);
  const descriptionId = useId();
  const asOption = value
    ? { ...value, showText: "showText" in value ? value.showText : true }
    : undefined;
  return (
    <section className="media-ui media-attachment" aria-label={label}>
      <h3>{label}</h3>
      {value ? (
        <>
          {canPreview && <ImagePreview gameId={gameId} {...value} />}
          <label>
            Alternative text — {label}
            <textarea
              value={value.alt}
              maxLength={300}
              required
              disabled={disabled}
              aria-describedby={descriptionId}
              onChange={(e) => onChange({ ...asOption!, alt: e.target.value })}
            />
          </label>
          <p id={descriptionId}>
            Players can read this description. Describe the image fairly without
            giving away the answer. Review it after replacing an image.
          </p>
          {option && (
            <label>
              <input
                type="checkbox"
                checked={asOption!.showText}
                disabled={disabled}
                onChange={(e) =>
                  onChange({ ...asOption!, showText: e.target.checked })
                }
              />{" "}
              Show option text with image
            </label>
          )}
          {option && !asOption!.showText && (
            <p>
              The option label remains required for accessibility and for use if
              the image cannot load.
            </p>
          )}
        </>
      ) : (
        <p>No image attached.</p>
      )}
      <div className="media-toolbar">
        <button type="button" disabled={disabled} onClick={() => setOpen(true)}>
          {value ? "Replace" : "Choose or upload"} {label.toLowerCase()}
        </button>
        {value && (
          <button
            type="button"
            disabled={disabled}
            onClick={() => onChange(undefined)}
          >
            Remove {label.toLowerCase()}
          </button>
        )}
      </div>
      {open && (
        <ImageLibrary
          gameId={gameId}
          readOnly={disabled}
          onClose={() => setOpen(false)}
          onMutationError={onMutationError}
          onSelect={(image) => {
            onChange({
              imageId: image.id,
              alt: value?.alt ?? "",
              showText: asOption?.showText ?? true,
              width: image.width,
              height: image.height,
              byteSize: image.byteSize,
            });
            setOpen(false);
          }}
        />
      )}
    </section>
  );
}

export function QuestionImages({
  gameId,
  media,
}: {
  gameId: number;
  media?: QuestionMedia;
}) {
  const [open, setOpen] = useState(false);
  const images = [
    ...(media?.prompt ? [{ label: "Prompt image", image: media.prompt }] : []),
    ...(media?.canvas
      ? [{ label: "Canvas clue image", image: media.canvas }]
      : []),
    ...Object.entries(media?.options ?? {}).map(([index, image]) => ({
      label: `Option ${Number(index) + 1} image${image.showText ? " with text" : " (image only)"}`,
      image,
    })),
  ];
  if (!images.length) return null;
  return (
    <details
      className="media-ui media-attachment"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary>View attached images ({images.length})</summary>
      {open &&
        images.map(({ label, image }) => (
          <section key={label}>
            <h4>{label}</h4>
            <ImagePreview gameId={gameId} {...image} />
            <p>{image.alt}</p>
          </section>
        ))}
    </details>
  );
}
