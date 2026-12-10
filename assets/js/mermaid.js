// Blowfish calls one of these hooks each time it renders diagrams.
function initMermaidLight() {
  mermaid.initialize({ theme: "default" });
}

function initMermaidDark() {
  initMermaidLight();
}
