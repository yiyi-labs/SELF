# Phone freckle example

The phone project `olay_harmony` now provides the same local freckle answer and three photographic skin variants as the tablet. It applies to every viewed asset on a phone after the user submits their own selected-area question. Neither the question nor an example shortcut is prefilled.

The existing phone `bubbleLeft` and vertical anchor equation, 330 vp width cap, 14 vp padding, background, border and corner radius are retained. The content is measured inside a scroll container and its height animates naturally, capped by the remaining viewport. No tablet selection-frame geometry is imported.

The local answer waits 2,400 ms, then follows the existing normal reply line reveal and blur timing. Images and care appear after the final line clears. Selection/model changes, dismissal and disposal invalidate delayed answers. Try-on buttons only record a chosen style and show placeholder feedback; they do not recolor the model. Care dismissal is respected.

Photos reuse the tablet's real cheek photographs and preserve freckles. Attribution and CC BY-SA 4.0 license are included in the app resources.

Validation:

- `node --test viewer-gs/tests/freckle-demo.test.mjs`: 5 passed, 0 failed. Covers multiple assets, delay/reveal, selection composer, cancellation, placeholder buttons, product opt-out and original phone anchors with natural height limits.
- `scripts/Build-Hap.ps1`: BUILD SUCCESSFUL; final incremental compilation completed in 16 s 391 ms. Existing ArkTS warnings remain.
- Device `4VH0225A23002572`: queried type `phone`, model `LMR-AL00`; installation of the final signed HAP succeeded.
- Live UI verification was unavailable because this phone was locked and the platform refused to launch the app. No screen-unlock or other-app interaction was performed.

The tablet project implementation and the other connected tablet were not updated during this phone port.
