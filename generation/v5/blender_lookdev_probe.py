#!/usr/bin/env python3
"""
Code2Video v5.2 — L1.5 Sparse Full-Quality Blender Look-Dev Probe (~6-15s).

Closes the Sim-to-Final optical gap between L0/L1 (0-pixel projection / clay proxy)
and full-sequence L2 Cycles rendering (6+ min):
  - Reuses the generic task-agnostic scene loader (`--blend`, standard native `bpy` script,
    or optional parametric rig script).
  - Renders ONLY 3-5 sparse representative keyframes at FULL production Cycles material/lighting
    settings (optional `--samples` override).
  - Runs deterministic pixel photometry diagnostics on each rendered PNG using Blender's built-in
    image pixel buffer (zero external Python dependencies):
      * LOOKDEV_CRUSHED_DARK: unlit HDRI / dead-black metallic / missing lights
      * LOOKDEV_CLIPPED_HIGHLIGHT: blown-out exposure / runaway emission
      * LOOKDEV_FLAT_FRAME: completely flat / blank render

Usage:
  blender --background --python generation/v5/blender_lookdev_probe.py -- \
    --script /path/to/scene.py --out-dir /path/to/lookdev_out --num-frames 4
  blender --background --python generation/v5/blender_lookdev_probe.py -- \
    --blend /path/to/scene.blend --out-dir /path/to/lookdev_out --frames-list 1,60,150,280
"""
import argparse
import importlib.util
import json
import os
import sys
import time
import bpy


def _load_probe_module():
    here = os.path.dirname(os.path.abspath(__file__))
    ir_probe_path = os.path.join(here, "blender_ir_probe.py")
    spec = importlib.util.spec_from_file_location("c2v_blender_ir_probe", ir_probe_path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def select_sparse_frames(f_start, f_end, num_frames=4, explicit_list=None):
    if explicit_list:
        vals = [int(x.strip()) for x in explicit_list.split(",") if x.strip()]
        return sorted(set(max(f_start, min(f_end, v)) for v in vals))
    span = max(0, f_end - f_start)
    if span == 0 or num_frames <= 1:
        return [f_start]
    k = max(2, min(8, int(num_frames)))
    # Sample interior & boundary keyframes (e.g. 8%, 36%, 64%, 92% for k=4) to avoid pure fade-in black frame 0
    if k == 2:
        fracs = [0.2, 0.8]
    else:
        fracs = [0.08 + (0.84 * i) / (k - 1) for i in range(k)]
    return sorted(set(f_start + int(round(span * r)) for r in fracs))


def analyze_rendered_png_photometry(png_path):
    """
    Pure Blender display-space (Non-Color sRGB bytes) pixel buffer photometry check
    (zero PIL/numpy dependency). Respects film_transparent alpha masks so RGBA compositing
    plates with transparent backgrounds are never falsely flagged as crushed black.
    """
    img = bpy.data.images.load(png_path, check_existing=False)
    try:
        # Read exact display-encoded PNG values in [0..1] (avoid sRGB->SceneLinear gamma crush!)
        try:
            img.colorspace_settings.name = "Non-Color"
        except Exception:
            pass
        w, h = img.size[0], img.size[1]
        px = list(img.pixels)  # flat RGBA float [0..1]
        total_px = w * h
        stride = max(1, total_px // 32768)
        all_lumas = []
        opaque_lumas = []
        clipped_white = 0
        crushed_black = 0
        opaque_sampled = 0
        sampled = 0
        for idx in range(0, total_px, stride):
            o = idx * 4
            r = max(0.0, min(1.0, px[o]))
            g = max(0.0, min(1.0, px[o + 1]))
            b = max(0.0, min(1.0, px[o + 2]))
            a = max(0.0, min(1.0, px[o + 3]))
            luma = (0.2126 * r + 0.7152 * g + 0.0722 * b) * 255.0
            all_lumas.append(luma)
            if a > 0.05:
                opaque_lumas.append(luma)
                opaque_sampled += 1
                if r >= 0.985 and g >= 0.985 and b >= 0.985:
                    clipped_white += 1
                if luma <= 8.0:
                    crushed_black += 1
            sampled += 1

        opaque_ratio = opaque_sampled / max(1, sampled)
        use_lumas = opaque_lumas if (opaque_ratio >= 0.03 and len(opaque_lumas) >= 32) else all_lumas
        denom = max(1, opaque_sampled if use_lumas is opaque_lumas else sampled)
        use_lumas.sort()
        n = max(1, len(use_lumas))

        def pct(p):
            i = max(0, min(n - 1, int(round(p * (n - 1)))))
            return round(use_lumas[i], 2)

        mean_luma = round(sum(use_lumas) / n, 2)
        p05 = pct(0.05)
        p10 = pct(0.10)
        p50 = pct(0.50)
        p90 = pct(0.90)
        p95 = pct(0.95)
        p99 = pct(0.99)
        clipped_ratio = round(clipped_white / denom, 4)
        crushed_ratio = round(crushed_black / denom, 4)
        dynamic_range = round(p95 - p05, 2)
        return {
            "width": w,
            "height": h,
            "opaqueRatio": round(opaque_ratio, 4),
            "meanLuma": mean_luma,
            "p05Luma": p05,
            "p10Luma": p10,
            "p50Luma": p50,
            "p90Luma": p90,
            "p95Luma": p95,
            "p99Luma": p99,
            "dynamicRange": dynamic_range,
            "clippedWhiteRatio": clipped_ratio,
            "crushedBlackRatio": crushed_ratio,
        }
    finally:
        bpy.data.images.remove(img)


def main():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser()
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument("--script", help="Path to any standard bpy script or parametric rig script")
    src.add_argument("--blend", help="Path to a native .blend file")
    parser.add_argument("--out-dir", required=True, help="Output directory for lookdev stills & report JSON")
    parser.add_argument("--num-frames", type=int, default=4, help="Number of sparse keyframes to render (default 4)")
    parser.add_argument("--frames-list", type=str, default="", help="Explicit comma-separated frame numbers")
    parser.add_argument("--frames", type=int, default=None, help="Override total frame count")
    parser.add_argument("--fps", type=int, default=None, help="Override FPS")
    parser.add_argument("--samples", type=int, default=None, help="Optional Cycles sample override for L1.5")
    parser.add_argument("--res-scale", type=int, default=100, help="Render resolution percentage (default 100)")
    args = parser.parse_args(argv)

    os.makedirs(args.out_dir, exist_ok=True)
    t0 = time.time()

    ir_probe = _load_probe_module()
    prod_samples = args.samples if args.samples is not None else 48
    prod_threads = max(1, os.cpu_count() or 8)
    scene, cam, step_frame, f_start, f_end, fps, loader_mode = ir_probe.load_scene_driver(
        args, preview_samples=prod_samples, preview_threads=prod_threads
    )
    scene.camera = cam
    scene.render.threads_mode = "AUTO"
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.render.resolution_percentage = max(25, min(100, int(args.res_scale)))
    if args.samples is not None and hasattr(scene, "cycles"):
        scene.cycles.samples = max(1, int(args.samples))

    chosen_frames = select_sparse_frames(f_start, f_end, args.num_frames, args.frames_list or None)
    stills = []
    defects = []

    for f in chosen_frames:
        tf0 = time.time()
        step_frame(f)
        bpy.context.view_layer.update()
        out_png = os.path.join(args.out_dir, f"lookdev_f{f:04d}.png")
        scene.render.filepath = out_png
        bpy.ops.render.render(write_still=True)
        metrics = analyze_rendered_png_photometry(out_png)
        t_sec = round((f - f_start) / float(fps), 3)
        stills.append({
            "frame": f,
            "timeSec": t_sec,
            "pngPath": out_png,
            "renderSec": round(time.time() - tf0, 2),
            "photometry": metrics,
        })

        # Require both p90 and high-percentile p99 to be dark so compact bright subjects on dark/space studio backdrops pass
        is_crushed_dark = (metrics["p90Luma"] < 24.0 and metrics["p99Luma"] < 55.0) or (
            metrics["crushedBlackRatio"] > 0.92 and metrics["p99Luma"] < 65.0
        )
        if is_crushed_dark:
            defects.append({
                "code": "LOOKDEV_CRUSHED_DARK",
                "severity": "major",
                "frame": f,
                "timeSec": t_sec,
                "p90Luma": metrics["p90Luma"],
                "p99Luma": metrics["p99Luma"],
                "crushedBlackRatio": metrics["crushedBlackRatio"],
                "message": f"L1.5 look-dev frame f{f} suffers crushed darkness (p90={metrics['p90Luma']}, p99={metrics['p99Luma']}, crushedBlack={metrics['crushedBlackRatio']*100:.1f}%) — check HDRI/lights/metallic shaders before L2 bake.",
            })
        elif metrics["dynamicRange"] < 6.0 and (metrics["p99Luma"] - metrics["p05Luma"]) < 15.0:
            defects.append({
                "code": "LOOKDEV_FLAT_FRAME",
                "severity": "major",
                "frame": f,
                "timeSec": t_sec,
                "dynamicRange": metrics["dynamicRange"],
                "meanLuma": metrics["meanLuma"],
                "message": f"L1.5 look-dev frame f{f} is visually flat (p95-p05={metrics['dynamicRange']}, meanLuma={metrics['meanLuma']}).",
            })
        if metrics["clippedWhiteRatio"] > 0.35:
            defects.append({
                "code": "LOOKDEV_CLIPPED_HIGHLIGHT",
                "severity": "major",
                "frame": f,
                "timeSec": t_sec,
                "clippedWhiteRatio": metrics["clippedWhiteRatio"],
                "message": f"L1.5 look-dev frame f{f} has severe blown-out highlights ({metrics['clippedWhiteRatio']*100:.1f}% pixels >=250) — check emission/exposure before L2 bake.",
            })

    elapsed = round(time.time() - t0, 2)
    report = {
        "version": "c2v-v5.2-lookdev-l15-v1",
        "engine": str(scene.render.engine),
        "loaderMode": loader_mode,
        "source": args.blend or args.script,
        "fps": fps,
        "resolution": [
            int(scene.render.resolution_x * scene.render.resolution_percentage / 100),
            int(scene.render.resolution_y * scene.render.resolution_percentage / 100),
        ],
        "cyclesSamples": int(scene.cycles.samples) if hasattr(scene, "cycles") else None,
        "elapsedSec": elapsed,
        "passed": len([d for d in defects if d["severity"] in ("critical", "major")]) == 0,
        "stills": stills,
        "defects": defects,
    }
    report_path = os.path.join(args.out_dir, "lookdev_report.json")
    with open(report_path, "w", encoding="utf-8") as fp:
        json.dump(report, fp, indent=2)
    print(
        f"BLENDER_L15_LOOKDEV_DONE frames={len(stills)} elapsed_sec={elapsed} "
        f"defects={len(defects)} passed={report['passed']}"
    )


if __name__ == "__main__":
    main()
