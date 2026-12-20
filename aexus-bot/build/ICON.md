# Aexus Bot app icon

The app icon uses the user-provided `app_icon.png` at the project root.
`scripts/build-icon.mjs` (`sharp` + macOS `iconutil`) resizes and encodes the supplied image.

- Source: `../app_icon.png` (1024 × 1024 pixels, transparent macOS squircle).
- Preview: `icon.png` (1024 × 1024 pixels).
- Packaged icon: `icon.icns` (16–1024 pixels, including Retina sizes).
- Rebuild: `npm run build:icon`; `npm run app` and `npm run dist` also rebuild it.
