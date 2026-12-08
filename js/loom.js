// Doorway — Loom recorder on the computer page.
// Uses Loom's record SDK. Videos save to the Loom account signed in on this
// browser (the firm's workspace); only the link is stored in Doorway.

let instance = null;

export async function attachLoom(buttonEl, publicAppId, onVideo) {
  if (!publicAppId) throw new Error("Loom isn't set up yet (missing Public App ID in config.js).");
  const { isSupported } = await import("https://esm.sh/@loomhq/record-sdk@4/is-supported");
  const { supported, error } = await isSupported();
  if (!supported) throw new Error(`Loom can't record in this browser (${error}). Use Chrome or Edge on a computer.`);
  if (!instance) {
    const { createInstance } = await import("https://esm.sh/@loomhq/record-sdk@4");
    instance = await createInstance({
      mode: "standard",
      publicAppId,
      config: { insertButtonText: "Send message" },
    });
  }
  const sdkButton = instance.configureButton({ element: buttonEl });
  sdkButton.on("insert-click", (video) => onVideo(video));
  return sdkButton;
}
