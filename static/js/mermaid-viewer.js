for (const diagram of document.querySelectorAll(".mermaid-diagram")) {
  const frame = diagram.querySelector(".mermaid-frame");
  const canvas = frame.querySelector("pre");
  const dialog = diagram.querySelector("dialog");
  const expand = frame.querySelector('[data-action="expand"]');
  const close = frame.querySelector('[data-action="close"]');
  const copyStatus = frame.querySelector(".mermaid-copy-status");
  let svg, original, inlineView, drag, copyTimer;
  let suppressClick = false;

  function getDiagram() {
    const rendered = canvas.querySelector(":scope > svg");
    if (rendered !== svg) {
      svg = rendered;
      if (svg) original = svg.getAttribute("viewBox");
    }
    return svg?.viewBox.baseVal.width > 0;
  }

  function pointOnDiagram(x, y) {
    return new DOMPoint(x, y).matrixTransform(svg.getScreenCTM().inverse());
  }

  function activateCanvas() {
    if (dialog.open || frame.hasAttribute("data-active")) return;
    canvas.style.setProperty("--canvas-height", canvas.clientHeight + "px");
    frame.setAttribute("data-active", "");
  }

  function setView(x, y, width, height) {
    svg.setAttribute("viewBox", [x, y, width, height].join(" "));
  }

  function pan(dx, dy) {
    activateCanvas();
    const box = svg.viewBox.baseVal;
    const scale = svg.getScreenCTM().a;
    setView(box.x + dx / scale, box.y + dy / scale, box.width, box.height);
  }

  function zoom(factor, clientX, clientY) {
    activateCanvas();
    const point = pointOnDiagram(clientX, clientY);
    const box = svg.viewBox.baseVal;
    const originalWidth = Number(original.split(/[ ,]+/)[2]);
    const width = Math.max(originalWidth / 32, Math.min(originalWidth * 2, box.width / factor));
    const ratio = width / box.width;
    setView(point.x + (box.x - point.x) * ratio, point.y + (box.y - point.y) * ratio, width, box.height * ratio);
  }

  function openViewer(event) {
    const box = svg.viewBox.baseVal;
    const point = svg.contains(event.target)
      ? pointOnDiagram(event.clientX, event.clientY)
      : { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    const scale = svg.getScreenCTM().a;
    inlineView = svg.getAttribute("viewBox");
    diagram.style.height = frame.offsetHeight + "px";
    dialog.append(frame);
    dialog.showModal();
    svg.setAttribute("viewBox", original);
    const fit = svg.getScreenCTM().a;
    const ratio = fit / Math.max(fit, 1, scale * 1.5);
    const width = box.width * ratio;
    const height = box.height * ratio;
    setView(point.x - width / 2, point.y - height / 2, width, height);
    close.focus({ preventScroll: true });
  }

  dialog.addEventListener("close", () => {
    svg.setAttribute("viewBox", inlineView);
    diagram.prepend(frame);
    diagram.style.removeProperty("height");
    expand.focus({ preventScroll: true });
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });

  async function copySource() {
    clearTimeout(copyTimer);
    try {
      await navigator.clipboard.writeText(diagram.dataset.source);
      copyStatus.textContent = "已复制";
    } catch {
      copyStatus.textContent = "未能复制，请检查浏览器剪贴板权限";
    }
    copyTimer = setTimeout(() => { copyStatus.textContent = ""; }, 2000);
  }

  const directions = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
  frame.addEventListener("click", (event) => {
    const action = event.target.closest("button")?.dataset.action;
    if (action === "copy") return copySource();
    if (action === "close") return dialog.close();
    if (!getDiagram()) return;
    if (action === "expand") return openViewer(event);
    if (action === "fit") {
      svg.setAttribute("viewBox", original);
      if (!dialog.open) {
        frame.removeAttribute("data-active");
        canvas.style.removeProperty("--canvas-height");
      }
      return;
    }
    if (action in directions) {
      const [x, y] = directions[action];
      pan(x * canvas.clientWidth / 5, y * canvas.clientHeight / 5);
    } else if (action === "in" || action === "out") {
      const rect = canvas.getBoundingClientRect();
      zoom(action === "in" ? 1.5 : 1 / 1.5, rect.left + rect.width / 2, rect.top + rect.height / 2);
    } else if (!dialog.open && !suppressClick && svg.contains(event.target) && !event.target.closest("a")) {
      openViewer(event);
    }
  });

  canvas.addEventListener("wheel", (event) => {
    if ((!dialog.open && !event.ctrlKey && !event.metaKey) || !event.deltaY || !getDiagram()) return;
    event.preventDefault();
    zoom(event.deltaY < 0 ? 1.15 : 1 / 1.15, event.clientX, event.clientY);
  }, { passive: false });

  canvas.addEventListener("pointerdown", (event) => {
    suppressClick = false;
    if (!event.isPrimary || event.button !== 0 || event.target.closest("a") || !getDiagram()) return;
    if (!dialog.open && !frame.hasAttribute("data-active") && event.pointerType !== "mouse") return;
    drag = { x: event.clientX, y: event.clientY, id: event.pointerId };
  });
  canvas.addEventListener("pointermove", (event) => {
    if (drag?.id !== event.pointerId) return;
    const dx = drag.x - event.clientX, dy = drag.y - event.clientY;
    if (!suppressClick && Math.hypot(dx, dy) < 4) return;
    canvas.setPointerCapture(event.pointerId);
    suppressClick = true;
    pan(dx, dy);
    drag.x = event.clientX;
    drag.y = event.clientY;
  });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture", "pointerleave"]) {
    canvas.addEventListener(type, event => {
      if (type !== "pointerleave" || !canvas.hasPointerCapture(event.pointerId)) drag = null;
    });
  }
}
