// Test-only host. Observe the actual control's callback; never inject its selection/view state.
import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "../../frontend/player/src/index.css";
import MapCanvas from "../../frontend/player/src/components/map/MapCanvas";
function Harness() {
  const [selected, setSelected] = useState<string | null>(null);
  const [clue, setClue] = useState(
    new URLSearchParams(location.search).has("clue"),
  );
  const [decoded, setDecoded] = useState<HTMLImageElement>();
  const [status, setStatus] = useState<"loading" | "ready" | "failed">(
    "loading",
  );
  const [painted, setPainted] = useState(false);
  const [geometryReady, setGeometryReady] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const attachment = {
    imageId: "fixture",
    alt: "A red square beside a blue circle",
  };
  useEffect(() => {
    if (!clue) return;
    let active = true;
    setStatus("loading");
    setPainted(false);
    const image = new Image();
    image.src = "/tests/fixtures/images/shapes.png";
    image
      .decode()
      .then(() => {
        if (active) {
          setDecoded(image);
          setStatus("ready");
        }
      })
      .catch(() => {
        if (active) setStatus("failed");
      });
    return () => {
      active = false;
      image.src = "";
    };
  }, [clue, attempt]);
  return (
    <>
      <MapCanvas
        selected={selected}
        onSelect={setSelected}
        onReady={() => setGeometryReady(true)}
        clue={clue ? attachment : undefined}
        clueResource={{ descriptor: attachment, status, decoded }}
        renderKey={String(attempt)}
        onClueReady={() => setPainted(true)}
        onClueFailure={() => {
          setStatus("failed");
          setPainted(false);
        }}
      />
      <output aria-label="Test callback">{selected ?? ""}</output>
      <output aria-label="Geometry draw status">
        {geometryReady ? "painted" : "loading"}
      </output>
      <output aria-label="Clue draw status">
        {clue ? (painted ? "painted" : status) : "absent"}
      </output>
      <button onClick={() => setClue(!clue)}>Toggle test clue</button>
      <button onClick={() => setAttempt((n) => n + 1)}>Retry test clue</button>
    </>
  );
}
createRoot(document.getElementById("root")!).render(<Harness />);
