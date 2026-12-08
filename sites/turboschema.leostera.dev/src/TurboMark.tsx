import { useEffect, useRef, useState } from "react";
import { animateBolt } from "./bolt";

/** The golden turboschema bolt, animated on canvas with SVG fallback. */
export function TurboMark() {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [plain, setPlain] = useState(false);

  useEffect(() => {
    const element = canvas.current;
    const ctx = element?.getContext("2d");
    if (!element || !ctx) {
      setPlain(true);
      return;
    }
    return animateBolt(element, ctx);
  }, []);

  if (plain) return <img src="/turboschema.svg" width="64" height="64" alt="" aria-hidden="true" />;
  return <canvas ref={canvas} width="64" height="64" aria-hidden="true" />;
}
