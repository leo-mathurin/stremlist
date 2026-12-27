import { useEffect, type RefObject } from "react";

/**
 * Colors the page edges next to Safari's bars like the content behind them.
 * It sets the colors on the four elements that show them: a custom property on
 * the root makes the browser restyle every element of the page.
 */
export function useSafariEdges(panelRef: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;

    const root = document.documentElement;
    const topEdge = document.querySelector<HTMLElement>(".edge-top");
    const bottomEdge = document.querySelector<HTMLElement>(".edge-bottom");
    const targets = {
      top: [
        { style: root.style, property: "background-color" },
        { style: topEdge?.style, property: "--edge-top-background" },
      ],
      bottom: [
        { style: document.body.style, property: "background-color" },
        { style: bottomEdge?.style, property: "--edge-bottom-background" },
      ],
    };
    const previous = [...targets.top, ...targets.bottom].map((target) => ({
      ...target,
      value: target.style?.getPropertyValue(target.property) ?? "",
    }));
    const theme = document.querySelector<HTMLMetaElement>(
      'meta[name="theme-color"]',
    );
    const previousTheme = theme?.content;
    const mobile = window.matchMedia("(max-width: 1023px)");
    const viewport = window.visualViewport;
    let topColor = "";
    let bottomColor = "";
    let frame = 0;

    const update = () => {
      const palette = getComputedStyle(root);
      const paper = palette.getPropertyValue("--color-paper").trim();
      const ink = palette.getPropertyValue("--color-ink").trim();
      const bounds = panel.getBoundingClientRect();
      const top = viewport?.offsetTop ?? 0;
      const bottom = top + (viewport?.height ?? window.innerHeight);
      const colorAt = (y: number) =>
        mobile.matches && y >= bounds.top && y < bounds.bottom ? ink : paper;
      const topStyle = topEdge ? getComputedStyle(topEdge) : null;
      const bottomStyle = bottomEdge ? getComputedStyle(bottomEdge) : null;
      const topInset = topStyle
        ? Math.max(0, parseFloat(topStyle.height) + parseFloat(topStyle.top))
        : 5;
      const bottomInset = bottomStyle
        ? Math.max(
            0,
            parseFloat(bottomStyle.height) + parseFloat(bottomStyle.bottom),
          )
        : 5;
      const nextTop = colorAt(top + topInset);
      const nextBottom = colorAt(bottom - bottomInset - 1);
      if (nextTop !== topColor) {
        topColor = nextTop;
        for (const { style, property } of targets.top)
          style?.setProperty(property, nextTop);
        if (theme) theme.content = nextTop;
      }
      if (nextBottom !== bottomColor) {
        bottomColor = nextBottom;
        for (const { style, property } of targets.bottom)
          style?.setProperty(property, nextBottom);
      }
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(update);
    };

    update();
    const observer = new ResizeObserver(schedule);
    observer.observe(panel);
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    window.addEventListener("pageshow", schedule);
    mobile.addEventListener("change", schedule);
    viewport?.addEventListener("resize", schedule);
    viewport?.addEventListener("scroll", schedule);

    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("pageshow", schedule);
      mobile.removeEventListener("change", schedule);
      viewport?.removeEventListener("resize", schedule);
      viewport?.removeEventListener("scroll", schedule);
      for (const { style, property, value } of previous)
        style?.setProperty(property, value);
      if (theme && previousTheme !== undefined) theme.content = previousTheme;
    };
  }, [panelRef]);
}
