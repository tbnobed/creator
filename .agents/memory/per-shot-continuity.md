---
name: Per-shot continuity
description: Production shots decide cut vs continuous per shot; rules for start frames, drift checks and backend labels.
---
Each production shot has a continuity mode, "cut" by default. A cut starts from a fresh keyframe built from the approved scene image, cast references and the shot description. It never uses the previous shot's last frame. A continuous shot uses the previous shot's lossless PNG last frame, saved from the decoded frames before encoding (never pulled from the H.264 file), and histogram-matched to the approved scene image. At most 3 continuous shots run in a row, then the next shot is forced to cut. Drift is measured cumulatively against the approved scene image (first and last frame, luma plus sharpness), not as a per-step drop.
**Why:** the user saw every scene get progressively blurrier and darker when shots chained last frames, and specified this design.
**How to apply:** do not reintroduce H.264 last-frame extraction or per-step exposure checks. When the lossless frame is missing or drift exceeds thresholds, force a cut and record the reason instead of failing the shot. Cards must show the backend that actually rendered the shot and flag a local fallback.
