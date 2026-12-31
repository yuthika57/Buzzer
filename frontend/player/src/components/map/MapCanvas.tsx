import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { ImageAttachment } from "../../../../shared/media";
import type { MediaResource } from "../../../../shared/mediaResources";
import { geoMercator, geoNaturalEarth1, geoPath, geoArea } from "d3-geo";
import { select } from "d3-selection";
import { zoom, zoomIdentity, zoomTransform, type ZoomBehavior } from "d3-zoom";
import { loadMap, mapCatalog, type MapFeatures } from "./mapData";
import "./map.css";

type View = keyof typeof mapCatalog.views;
type Point = [number, number];
type Drawn = { id: string | null; path: Path2D; bounds: [Point, Point] };
const MAX_ZOOM = 4096; // Real microstate polygons remain usable without marker targets.
interface Props {
  selected: string | null;
  correct?: string | null;
  onSelect?: (id: string | null) => void;
  disabled?: boolean;
  readOnly?: boolean;
  onReady?: () => void;
  onFailure?: () => void;
  renderKey?: string;
  onRetry?: () => void;
  clue?: ImageAttachment;
  clueResource?: MediaResource;
  onClueReady?: () => void;
  onClueFailure?: () => void;
}

export default function MapCanvas({
  selected,
  correct,
  onSelect,
  disabled = false,
  readOnly = false,
  onReady,
  onFailure,
  renderKey,
  onRetry,
  clue,
  clueResource,
  onClueReady,
  onClueFailure,
}: Props) {
  const clueDescription = useId();
  const canvas = useRef<HTMLCanvasElement>(null);
  const container = useRef<HTMLDivElement>(null);
  const [features, setFeatures] = useState<MapFeatures | null>(null);
  const orderedFeatures = useMemo(
    () =>
      features
        ? [...features.features].sort((a, b) => geoArea(b) - geoArea(a))
        : [],
    [features],
  );
  const [error, setError] = useState(false);
  const [selectionVisible, setSelectionVisible] = useState(true);
  const [width, setWidth] = useState(316);
  const height = 360;
  const band = clue ? 144 : 0;
  const totalHeight = height + band;
  const clueImage = clueResource?.decoded;
  const clueStatus = clueResource?.status;
  const [view, setView] = useState<View>("World");
  const [transform, setTransform] = useState(zoomIdentity);
  const zoomBehavior = useRef<ZoomBehavior<HTMLCanvasElement, unknown>>();
  const [crosshair, setCrosshair] = useState<Point>([158, 180]);
  const [keyboard, setKeyboard] = useState(false);
  const [message, setMessage] = useState(
    "Tap a country. You can change your choice before Submit.",
  );
  const drawn = useRef<Drawn[]>([]);
  const pointers = useRef(new Set<number>());
  const [theme, setTheme] = useState(0);
  const drag = useRef<{ start: Point; moved: boolean } | null>(null);
  const readyRef = useRef(onReady);
  readyRef.current = onReady;
  const failureRef = useRef(onFailure);
  failureRef.current = onFailure;
  const clueReadyRef = useRef(onClueReady);
  clueReadyRef.current = onClueReady;
  const clueFailureRef = useRef(onClueFailure);
  clueFailureRef.current = onClueFailure;

  const load = useCallback(() => {
    setError(false);
    loadMap()
      .then(setFeatures)
      .catch(() => {
        setError(true);
        failureRef.current?.();
      });
  }, []);
  useEffect(load, [load]);
  useEffect(() => {
    const changed = () => setTheme((n) => n + 1);
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const osChanged = () => {
      if (!document.documentElement.hasAttribute("data-theme")) changed();
    };
    media.addEventListener("change", osChanged);
    const observer = new MutationObserver(changed);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class", "data-theme"],
    });
    return () => {
      observer.disconnect();
      media.removeEventListener("change", osChanged);
    };
  }, []);
  // Moving between monitors can change the backing scale without changing CSS size.
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1);
  useEffect(() => {
    const resolution = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const changed = () => setDpr(window.devicePixelRatio || 1);
    resolution.addEventListener("change", changed);
    window.addEventListener("resize", changed);
    return () => {
      resolution.removeEventListener("change", changed);
      window.removeEventListener("resize", changed);
    };
  }, [dpr]);
  useEffect(() => {
    if (!container.current) return;
    const observer = new ResizeObserver((entries) => {
      setWidth(Math.max(1, Math.floor(entries[0].contentRect.width) - 4));
    });
    observer.observe(container.current);
    return () => observer.disconnect();
  }, []);

  // D3 and our hit tests both use the Canvas content box in CSS pixels.
  // Its transform includes the clue-band origin; the clue itself never moves.
  useLayoutEffect(() => {
    const c = canvas.current;
    if (!c) return;
    const extent: [Point, Point] = [
      [0, band],
      [width, band + height],
    ];
    const behavior = zoom<HTMLCanvasElement, unknown>()
      .extent(extent)
      .translateExtent(extent)
      .scaleExtent([1, MAX_ZOOM])
      .touchable(() => true)
      .clickDistance(8)
      .duration(0)
      .filter((event) => {
        const source = event.touches?.[0] ?? event;
        const rect = c.getBoundingClientRect();
        const y = source.clientY - rect.top - c.clientTop;
        return (
          (!event.ctrlKey || event.type === "wheel") &&
          !event.button &&
          y >= band &&
          y <= band + height
        );
      })
      .on("zoom", (event) => setTransform(event.transform));
    zoomBehavior.current = behavior;
    const selection = select(c).call(behavior).on("dblclick.zoom", null);
    // Consume wheel events even at the limits, but only inside geography.
    selection.on(
      "wheel.map",
      (event: WheelEvent) => {
        const y = event.clientY - c.getBoundingClientRect().top - c.clientTop;
        if (y >= band && y <= band + height) event.preventDefault();
      },
      { passive: false },
    );
    // Preserve the geography transform when the clue band or width changes.
    const previous = zoomTransform(c);
    const oldBand = Number(c.dataset.band ?? band);
    const adjusted = zoomIdentity
      .translate(previous.x, previous.y + (band - oldBand) * (1 - previous.k))
      .scale(previous.k);
    c.dataset.band = String(band);
    selection.call(
      behavior.transform,
      behavior.constrain()(adjusted, extent, extent),
    );
    setCrosshair(([x, y]) => [Math.min(width, x), y]);
    return () => {
      selection.on(".zoom", null).on(".map", null);
    };
  }, [width, band]);

  useLayoutEffect(() => {
    if (!canvas.current) return;
    const c = canvas.current;
    const context = c.getContext("2d");
    if (!context) {
      setError(true);
      failureRef.current?.();
      return;
    }
    c.width = Math.round(width * dpr);
    c.height = Math.round(totalHeight * dpr);
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    const tokens = getComputedStyle(c);
    const color = (name: string) =>
      tokens.getPropertyValue(`--map-${name}`).trim();
    if (band) {
      context.fillStyle = color("clue-background");
      context.fillRect(0, 0, width, band);
      let painted = false;
      if (clueStatus === "ready" && clueImage) {
        try {
          if (!clueImage.naturalWidth || !clueImage.naturalHeight)
            throw new Error("Image has no decoded pixels");
          const scale = Math.min(
            Math.max(1, width - 24) / clueImage.naturalWidth,
            (band - 24) / clueImage.naturalHeight,
          );
          const w = clueImage.naturalWidth * scale;
          const h = clueImage.naturalHeight * scale;
          context.fillStyle = tokens.getPropertyValue("--media-backing").trim();
          context.fillRect((width - w) / 2, (band - h) / 2, w, h);
          context.drawImage(clueImage, (width - w) / 2, (band - h) / 2, w, h);
          painted = true;
        } catch {
          clueFailureRef.current?.();
        }
      }
      if (painted) clueReadyRef.current?.();
      else {
        context.fillStyle = color("clue-text");
        context.font = `16px ${tokens.fontFamily}`;
        context.textAlign = "center";
        context.textBaseline = "middle";
        context.fillText(
          clueStatus === "failed"
            ? "Map clue unavailable"
            : "Loading map clue…",
          width / 2,
          band / 2,
          Math.max(1, width - 24),
        );
      }
    }
    // All projections, hit paths and keyboard coordinates stay
    // in the original 360px geography viewport. Only painting is translated.
    context.save();
    context.translate(0, band);
    context.beginPath();
    context.rect(0, 0, width, height);
    context.clip();
    context.fillStyle = color("ocean");
    context.fillRect(0, 0, width, height);
    if (!features) {
      context.restore();
      return;
    }
    let p;
    if (view === "World") {
      p = geoNaturalEarth1().fitExtent(
        [
          [12, 12],
          [width - 12, height - 12],
        ],
        { type: "Sphere" },
      );
    } else {
      const preset = mapCatalog.views[view];
      p = geoMercator().rotate(preset.rotate as Point);
      const [x0, y0, x1, y1] = preset.extent;
      const coordinates = [
        [x0, y0],
        [x1, y0],
        [x0, y1],
        [x1, y1],
      ].map(([x, y]) => [x - preset.rotate[0], y]);
      p.fitExtent(
        [
          [18, 18],
          [width - 18, height - 18],
        ],
        { type: "MultiPoint", coordinates },
      );
    }
    const [tx, ty] = p.translate();
    p.scale(p.scale() * transform.k).translate([
      tx * transform.k + transform.x,
      (ty + band) * transform.k + transform.y - band,
    ]);
    p.clipExtent([
      [0, 0],
      [width, height],
    ]);
    const path = geoPath(p);
    drawn.current = [];
    for (const feature of orderedFeatures) {
      const id = feature.properties.countryId;
      const outline = path(feature);
      if (!outline) continue;
      const bounds = path.bounds(feature) as [Point, Point];
      const shape = new Path2D(outline);
      drawn.current.push({ id, path: shape, bounds });
      context.fillStyle =
        id && id === correct
          ? color("correct")
          : id && id === selected
            ? color("selection")
            : id
              ? color("land")
              : color("background");
      context.strokeStyle =
        id && (id === selected || id === correct)
          ? color("outline")
          : color("border");
      context.lineWidth = id && (id === selected || id === correct) ? 2.5 : 0.8;
      context.fill(shape);
      context.stroke(shape);
    }
    if (keyboard && !readOnly) {
      context.strokeStyle = color("crosshair");
      context.lineWidth = 2;
      context.beginPath();
      context.moveTo(crosshair[0] - 10, crosshair[1]);
      context.lineTo(crosshair[0] + 10, crosshair[1]);
      context.moveTo(crosshair[0], crosshair[1] - 10);
      context.lineTo(crosshair[0], crosshair[1] + 10);
      context.stroke();
    }
    context.restore();
    setSelectionVisible(
      !selected || drawn.current.some((f) => f.id === selected),
    );
    readyRef.current?.();
  }, [
    renderKey,
    features,
    width,
    view,
    transform,
    selected,
    correct,
    keyboard,
    crosshair,
    readOnly,
    theme,
    dpr,
    band,
    totalHeight,
    clueImage,
    clueStatus,
  ]);

  const hit = (point: Point) => {
    if (disabled || readOnly || !features || !canvas.current) return;
    const context = canvas.current.getContext("2d")!;
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    const hits = drawn.current.filter(
      (item) =>
        point[0] >= item.bounds[0][0] &&
        point[0] <= item.bounds[1][0] &&
        point[1] >= item.bounds[0][1] &&
        point[1] <= item.bounds[1][1] &&
        context.isPointInPath(item.path, point[0], point[1]),
    );
    context.restore();
    // Hit the same topmost polygon that was painted. Enclaves/tiny shapes are
    // painted last; there are no invisible marker/nearest-country hit zones.
    const top = hits[hits.length - 1];
    if (top?.id) {
      onSelect?.(top.id);
      setMessage("Country selected.");
    } else {
      setMessage(
        top
          ? "Not selectable on this map."
          : "No country here. Your selection is unchanged.",
      );
    }
  };
  const changeView = (next: View) => {
    setView(next);
    if (canvas.current && zoomBehavior.current)
      select(canvas.current).call(zoomBehavior.current.transform, zoomIdentity);
    setCrosshair([width / 2, height / 2]);
  };
  const scaleBy = (factor: number) => {
    if (canvas.current && zoomBehavior.current)
      select(canvas.current).call(zoomBehavior.current.scaleBy, factor, [
        crosshair[0],
        crosshair[1] + band,
      ]);
  };
  const panBy = (x: number, y: number) => {
    if (canvas.current && zoomBehavior.current) {
      const k = zoomTransform(canvas.current).k;
      select(canvas.current).call(
        zoomBehavior.current.translateBy,
        x / k,
        y / k,
      );
    }
  };
  const showCountry = (id: string | null | undefined) => {
    const country = mapCatalog.countries.find((c) => c.countryId === id);
    if (!country || !canvas.current || !zoomBehavior.current || !features)
      return;
    const p = geoNaturalEarth1().fitExtent(
      [
        [12, 12],
        [width - 12, height - 12],
      ],
      { type: "Sphere" },
    );
    const point = p(country.focus as Point);
    if (!point) return;
    setView("World");
    // Frame a local area, retaining geographic context even for tiny islands.
    const k = country.marker ? 256 : 8;
    const next = zoomIdentity
      .translate(
        width / 2 - point[0] * k,
        band + height / 2 - (point[1] + band) * k,
      )
      .scale(k);
    const extent: [Point, Point] = [
      [0, band],
      [width, band + height],
    ];
    select(canvas.current).call(
      zoomBehavior.current.transform,
      zoomBehavior.current.constrain()(next, extent, extent),
    );
    setCrosshair([width / 2, height / 2]);
  };
  const pointFromEvent = (
    event: React.PointerEvent<HTMLCanvasElement>,
  ): Point => {
    const c = event.currentTarget;
    const rect = c.getBoundingClientRect();
    return [
      ((event.clientX - rect.left - c.clientLeft) * width) / c.clientWidth,
      ((event.clientY - rect.top - c.clientTop) * totalHeight) /
        c.clientHeight -
        band,
    ];
  };
  const inside = (p: Point) =>
    p[0] >= 0 && p[0] <= width && p[1] >= 0 && p[1] <= height;

  return (
    <div className="map-control" ref={container}>
      <>
        <div className="map-tools">
          <label>
            Map view{" "}
            <select
              aria-label="Map view"
              value={view}
              onChange={(e) => changeView(e.target.value as View)}
            >
              {(
                [
                  "World",
                  ...Object.keys(mapCatalog.views).filter((v) => v !== "World"),
                ] as View[]
              ).map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
        </div>
        <div className="map-tools">
          <button type="button" onClick={() => changeView("World")}>
            Reset map
          </button>
          {selected && (
            <button type="button" onClick={() => showCountry(selected)}>
              Show selection
            </button>
          )}
          {readOnly && correct && (
            <button type="button" onClick={() => showCountry(correct)}>
              Show correct country
            </button>
          )}
        </div>
      </>
      {error ? (
        <div role="alert">
          The map could not load.{" "}
          <button
            type="button"
            onClick={() => {
              onRetry?.();
              load();
            }}
          >
            Retry map
          </button>
        </div>
      ) : !features ? (
        <p role="status">Loading map…</p>
      ) : null}
      <canvas
        ref={canvas}
        tabIndex={0}
        role="img"
        aria-label={
          readOnly
            ? "Map result"
            : "Unlabeled country map. Arrow keys move crosshair, Shift for fine movement; Enter selects. Plus and minus zoom at the crosshair; Alt and arrow keys pan; Home resets."
        }
        aria-describedby={clue ? clueDescription : undefined}
        style={{
          width,
          height: totalHeight,
          boxSizing: "content-box",
          touchAction: "none",
        }}
        onFocus={() => setKeyboard(true)}
        onBlur={() => setKeyboard(false)}
        onKeyDown={(event) => {
          const step = event.shiftKey ? 1 : 10;
          const directions: Record<string, Point> = {
            ArrowLeft: [-step, 0],
            ArrowRight: [step, 0],
            ArrowUp: [0, -step],
            ArrowDown: [0, step],
          };
          if (directions[event.key]) {
            event.preventDefault();
            setKeyboard(true);
            const [x, y] = directions[event.key];
            if (event.altKey) panBy(-x * 3, -y * 3);
            else
              setCrosshair((p) => [
                Math.max(0, Math.min(width, p[0] + x)),
                Math.max(0, Math.min(height, p[1] + y)),
              ]);
          } else if (["+", "=", "-", "_"].includes(event.key)) {
            event.preventDefault();
            scaleBy(event.key === "-" || event.key === "_" ? 0.5 : 2);
          } else if (event.key === "Home" || event.key === "Escape") {
            event.preventDefault();
            changeView("World");
          } else if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            hit(crosshair);
          }
        }}
        onPointerDown={(event) => {
          setKeyboard(false);
          pointers.current.add(event.pointerId);
          if (pointers.current.size > 1 || event.button !== 0) {
            drag.current = null;
            return;
          }
          const point = pointFromEvent(event);
          drag.current = inside(point) ? { start: point, moved: false } : null;
        }}
        onPointerMove={(event) => {
          const d = drag.current;
          const p = pointFromEvent(event);
          if (d && Math.hypot(p[0] - d.start[0], p[1] - d.start[1]) > 8)
            d.moved = true;
        }}
        onPointerLeave={(event) => {
          pointers.current.delete(event.pointerId);
          drag.current = null;
        }}
        onPointerCancel={(event) => {
          pointers.current.delete(event.pointerId);
          drag.current = null;
        }}
        onPointerUp={(event) => {
          setKeyboard(false);
          pointers.current.delete(event.pointerId);
          const d = drag.current;
          drag.current = null;
          const p = pointFromEvent(event);
          if (
            d &&
            !d.moved &&
            inside(p) &&
            Math.hypot(p[0] - d.start[0], p[1] - d.start[1]) <= 8
          )
            hit(p);
        }}
      />
      {clue && (
        <p id={clueDescription} className="map-clue-description">
          Map clue: {clue.alt}
        </p>
      )}
      {clue && clueStatus === "failed" && (
        <p role="alert">
          {clueResource?.error || "The map clue could not be displayed."}
        </p>
      )}
      {!readOnly && (
        <>
          <p role="status" aria-live="polite">
            {selected
              ? `Country selected${selectionVisible ? "" : " (outside this view)"}. `
              : ""}
            {message === "Country selected." ? "" : message}
          </p>
          <p>
            Scroll or pinch to zoom; drag to pan. Keyboard: +/− zoom, Alt+arrows
            pan, arrows aim, Enter selects, Home resets.
          </p>
          <div className="map-tools">
            <button
              type="button"
              disabled={disabled || !selected}
              onClick={() => {
                onSelect?.(null);
                setMessage("Selection cleared.");
              }}
            >
              Clear
            </button>
          </div>
          <details>
            <summary>Keyboard and access help</summary>
            <p>
              Use arrows on the map to move the crosshair; Shift moves one
              pixel. Enter selects. Plus/minus zoom at the crosshair; Alt+arrows
              pan. Home resets. This spatial task has no country-name list. For
              nonvisual use, ask your teacher for an equivalent assessment.
            </p>
          </details>
        </>
      )}
    </div>
  );
}
