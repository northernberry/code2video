#!/usr/bin/env python3
"""
Code2Video v5 — Headless Blender Pre-Render SceneGeometryIR & Mesh Diagnostics Probe (~0.5-9s).

Runs ZERO Cycles ray-tracing pixels. Works with ANY standard Blender scene:
  1. Native `.blend` files (`--blend scene.blend`) using standard `scene.frame_set(f)`.
  2. Standard native `bpy` Python scripts (`--script scene.py`) that build objects & keyframes
     directly in `bpy.context.scene` (evaluated via standard `scene.frame_set(f)`).
  3. Optional parametric scripts exporting `build_scene(...)` / `apply_frame(rig, f)`.

Environment/backdrop classification is strictly task-agnostic:
  - Explicit custom property `obj["c2v_role"] == "environment"` / `"subject"` always wins.
  - Objects inside collections named `Environment` / `Backdrop` / `Studio` / `Stage`.
  - Truly universal studio backdrop names (`floor`, `ground`, `backdrop`, `sky`, `cyclorama`, `env`, `bg`, `grid`).
  - Geometric fallback: flat/full-frame backdrop surfaces spanning >=88% of viewport width & height
    or thin flat floor planes spanning >=85% viewport width.

Blender-specific static mesh diagnostics:
  - BLENDER_PILLOW_SHADING_RISK: smooth-shaded hard-surface faces meeting across sharp angles (>=55 deg)
    or large planar hard-surface faces bending into smooth bevel shoulders without WeightedNormal/EdgeSplit.
  - BLENDER_UNASSIGNED_MATERIAL: renderable subject mesh missing material slots.
  - BLENDER_CAMERA_CLIP_RANGE: subject crossing camera clip_start or clip_end.

Usage:
  blender --background --python generation/v5/blender_ir_probe.py -- \
    --script /path/to/scene.py --out /path/to/blender_ir_report.json
  blender --background --python generation/v5/blender_ir_probe.py -- \
    --blend /path/to/scene.blend --out /path/to/blender_ir_report.json
"""
import argparse
import importlib.util
import json
import math
import re
import sys
import time
import bpy
import bmesh
from mathutils import Vector
from bpy_extras.object_utils import world_to_camera_view

GENERIC_ENV_NAME_RE = re.compile(
    r"(^|[\W_])(floor|ground|backdrop|sky|skydome|cyclorama|studio_bg|env|environment|bg|background|grid)([\W_]|$)",
    re.IGNORECASE,
)
ENV_COLLECTION_RE = re.compile(r"^(environment|backdrop|studio|stage|background|env)$", re.IGNORECASE)


def is_explicit_or_named_environment(obj):
    role = str(obj.get("c2v_role", "")).strip().lower()
    if role == "subject":
        return False
    if role == "environment":
        return True
    for col in getattr(obj, "users_collection", []):
        if ENV_COLLECTION_RE.match(col.name.strip()):
            return True
    return bool(GENERIC_ENV_NAME_RE.search(obj.name))


def is_geometric_environment(obj, s_entry, W, H):
    role = str(obj.get("c2v_role", "")).strip().lower()
    if role == "subject":
        return False
    if role == "environment":
        return True
    raw = s_entry["rawBox"]
    z_span = abs(s_entry["worldMaxY"] - s_entry["worldMinY"])
    spans_full = raw[2] >= W * 0.88 and raw[3] >= H * 0.88
    flat_wide_floor = z_span <= 0.03 and raw[2] >= W * 0.85
    return spans_full or flat_wide_floor


def inspect_mesh_diagnostics(scene, subject_names=None):
    pillow_risks = []
    unassigned_materials = []

    for obj in scene.objects:
        if obj.type != "MESH" or obj.hide_render:
            continue
        if subject_names is not None and obj.name not in subject_names:
            continue
        if subject_names is None and is_explicit_or_named_environment(obj):
            continue
        if len(obj.data.materials) == 0:
            unassigned_materials.append(obj.name)

        # Check for smooth-shaded sharp edges without WeightedNormal or EdgeSplit modifier
        has_normal_fix = any(m.type in ("WEIGHTED_NORMAL", "EDGE_SPLIT") for m in obj.modifiers)
        has_smooth = any(p.use_smooth for p in obj.data.polygons)
        if has_smooth and not has_normal_fix:
            bm = bmesh.new()
            bm.from_mesh(obj.data)
            bm.edges.ensure_lookup_table()
            bm.faces.ensure_lookup_table()
            sharp_smooth_edges = 0
            max_angle_deg = 0.0
            for e in bm.edges:
                if len(e.link_faces) == 2 and e.smooth:
                    f0, f1 = e.link_faces[0], e.link_faces[1]
                    if f0.smooth and f1.smooth:
                        ang = math.degrees(e.calc_face_angle(0.0))
                        if ang >= 55.0:
                            sharp_smooth_edges += 1
                            if ang > max_angle_deg:
                                max_angle_deg = ang

            # Hard-surface bevel pillow-shading check:
            # Only fires when large planar faces (>=12x median face area) exist on a mesh with
            # near-orthogonal face pairs (>=75 deg apart, ruling out smooth organic spheres/ribbons)
            # AND those large planar faces share smooth edges turning >=22 deg into bevel strips.
            large_smooth_planar_faces = 0
            if len(bm.faces) > 6:
                areas = sorted(f.calc_area() for f in bm.faces)
                med_area = areas[len(areas) // 2]
                large_faces = [f for f in bm.faces if f.smooth and med_area > 1e-6 and f.calc_area() > med_area * 12.0]
                has_orthogonal_pair = False
                for i in range(len(large_faces)):
                    n0 = large_faces[i].normal
                    for j in range(i + 1, len(large_faces)):
                        n1 = large_faces[j].normal
                        if abs(n0.dot(n1)) <= 0.26:  # >= ~75 deg between large planar faces
                            has_orthogonal_pair = True
                            break
                    if has_orthogonal_pair:
                        break
                if has_orthogonal_pair:
                    for f in large_faces:
                        for edge in f.edges:
                            if len(edge.link_faces) == 2 and edge.smooth:
                                other = edge.link_faces[0] if edge.link_faces[1] == f else edge.link_faces[1]
                                ang = math.degrees(edge.calc_face_angle(0.0))
                                if other.smooth and ang >= 22.0:
                                    large_smooth_planar_faces += 1
                                    max_angle_deg = max(max_angle_deg, ang * 2.5)
                                    break
            bm.free()
            if sharp_smooth_edges > 0 or large_smooth_planar_faces >= 2:
                pillow_risks.append({
                    "object": obj.name,
                    "sharpSmoothEdges": sharp_smooth_edges + large_smooth_planar_faces,
                    "maxSharpAngleDeg": round(min(90.0, max_angle_deg), 1),
                })

    return pillow_risks, unassigned_materials


def project_object(scene, cam, obj, W, H, floor_z):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    eval_obj = obj.evaluated_get(depsgraph)
    mw = eval_obj.matrix_world
    pts = [mw @ Vector(c) for c in eval_obj.bound_box]
    min_x, min_y = 1e9, 1e9
    max_x, max_y = -1e9, -1e9
    world_min_z = 1e9
    world_max_z = -1e9
    near_clipped = False
    clip_violations = []
    clip_start = cam.data.clip_start
    clip_end = cam.data.clip_end

    for p in pts:
        if p.z < world_min_z:
            world_min_z = p.z
        if p.z > world_max_z:
            world_max_z = p.z
        ndc = world_to_camera_view(scene, cam, p)
        if ndc.z < clip_start:
            near_clipped = True
            clip_violations.append("below_clip_start")
        elif ndc.z > clip_end:
            clip_violations.append("beyond_clip_end")
        sx = ndc.x * W
        sy = (1.0 - ndc.y) * H  # screen Y-down matching DOM/Three.js convention
        if sx < min_x:
            min_x = sx
        if sx > max_x:
            max_x = sx
        if sy < min_y:
            min_y = sy
        if sy > max_y:
            max_y = sy

    raw_box = [round(min_x, 1), round(min_y, 1), round(max_x - min_x, 1), round(max_y - min_y, 1)]
    clamped_x0 = max(0.0, min_x)
    clamped_y0 = max(0.0, min_y)
    clamped_x1 = min(float(W), max_x)
    clamped_y1 = min(float(H), max_y)
    clamped_box = [
        round(clamped_x0, 1),
        round(clamped_y0, 1),
        round(max(0.0, clamped_x1 - clamped_x0), 1),
        round(max(0.0, clamped_y1 - clamped_y0), 1),
    ]
    margins = {
        "left": round(min_x, 1),
        "right": round(W - max_x, 1),
        "top": round(min_y, 1),
        "bottom": round(H - max_y, 1),
    }
    return {
        "id": obj.name,
        "role": "subject",
        "isEnvironment": False,
        "rawBox": raw_box,
        "box": clamped_box,
        "margins": margins,
        "nearClipped": near_clipped,
        "worldMinY": round(world_min_z, 4),  # mapped to universal vertical axis
        "worldMaxY": round(world_max_z, 4),
        "floorY": floor_z,
        "sourceEngine": "blender",
    }, clip_violations


def load_scene_driver(args, preview_samples=1, preview_threads=1):
    """
    Load either a native `.blend` file or any Python Blender script.
    Returns (scene, cam, step_frame_fn, frame_start, frame_end, fps, mode).
    """
    if args.blend:
        bpy.ops.wm.open_mainfile(filepath=args.blend)
        scene = bpy.context.scene
        cam = scene.camera
        if cam is None:
            cams = [o for o in scene.objects if o.type == "CAMERA"]
            cam = cams[0] if cams else None
        if cam is None:
            raise RuntimeError(f"No camera found in .blend file: {args.blend}")
        f_start = scene.frame_start
        f_end = f_start + args.frames - 1 if args.frames is not None else scene.frame_end
        fps = args.fps if args.fps is not None else scene.render.fps
        return scene, cam, lambda f: scene.frame_set(f), f_start, f_end, fps, "native_blend"

    spec = importlib.util.spec_from_file_location("target_blender_script", args.script)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)

    # Optional parametric rig compatibility (legacy/explicit build_scene + apply_frame)
    if hasattr(mod, "build_scene"):
        try:
            rig = mod.build_scene(preview_samples, preview_threads)
        except TypeError:
            rig = mod.build_scene()
        if isinstance(rig, dict) and "scene" in rig and "cam" in rig:
            scene = rig["scene"]
            cam = rig["cam"]
        else:
            scene = bpy.context.scene
            cam = scene.camera or next((o for o in scene.objects if o.type == "CAMERA"), None)
        if cam is None:
            raise RuntimeError(f"No active camera after build_scene() in {args.script}")
        if hasattr(mod, "apply_frame"):
            f_start = 0
            f_end = (args.frames if args.frames is not None else 300) - 1
            fps = args.fps if args.fps is not None else (scene.render.fps or 30)
            return scene, cam, lambda f: mod.apply_frame(rig, f), f_start, f_end, fps, "parametric_rig"
        f_start = scene.frame_start
        f_end = f_start + args.frames - 1 if args.frames is not None else scene.frame_end
        fps = args.fps if args.fps is not None else (scene.render.fps or 30)
        return scene, cam, lambda f: scene.frame_set(f), f_start, f_end, fps, "build_scene_native_frames"

    # Standard native bpy script: scene objects & keyframes/drivers already populated on exec
    scene = bpy.context.scene
    cam = scene.camera or next((o for o in scene.objects if o.type == "CAMERA"), None)
    if cam is None:
        raise RuntimeError(
            f"Standard Blender script {args.script} populated no active camera in bpy.context.scene."
        )
    f_start = scene.frame_start
    f_end = f_start + args.frames - 1 if args.frames is not None else scene.frame_end
    fps = args.fps if args.fps is not None else (scene.render.fps or 30)
    return scene, cam, lambda f: scene.frame_set(f), f_start, f_end, fps, "native_bpy_script"


def main():
    argv = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
    parser = argparse.ArgumentParser()
    src = parser.add_mutually_exclusive_group(required=True)
    src.add_argument("--script", help="Path to any standard bpy script or optional parametric rig script")
    src.add_argument("--blend", help="Path to a native .blend file")
    parser.add_argument("--out", required=True)
    parser.add_argument("--frames", type=int, default=None, help="Override frame count (defaults to scene frame range)")
    parser.add_argument("--fps", type=int, default=None, help="Override FPS (defaults to scene.render.fps)")
    parser.add_argument("--stride", type=int, default=1)
    parser.add_argument("--floor-z", type=float, default=0.0)
    parser.add_argument("--subjects", type=str, default="", help="Optional comma-separated foreground object prefixes")
    args = parser.parse_args(argv)

    t0 = time.time()
    scene, cam, step_frame, f_start, f_end, fps, loader_mode = load_scene_driver(args)
    W = scene.render.resolution_x
    H = scene.render.resolution_y

    prefixes = [p.strip() for p in args.subjects.split(",") if p.strip()]
    frames_out = []
    camera_clip_violations = []
    detected_subject_names = set()

    for idx_i, f in enumerate(range(f_start, f_end + 1, max(1, args.stride))):
        step_frame(f)
        bpy.context.view_layer.update()
        subjects = []
        for obj in scene.objects:
            if obj.type != "MESH" or obj.hide_render:
                continue
            if prefixes:
                if not any(obj.name.startswith(p) for p in prefixes):
                    continue
            else:
                if is_explicit_or_named_environment(obj):
                    continue
            s_entry, clip_viols = project_object(scene, cam, obj, W, H, args.floor_z)
            if not prefixes and is_geometric_environment(obj, s_entry, W, H):
                s_entry["role"] = "environment"
                s_entry["isEnvironment"] = True
            else:
                detected_subject_names.add(obj.name)
            subjects.append(s_entry)
            if not s_entry["isEnvironment"] and clip_viols:
                camera_clip_violations.append({
                    "frame": f,
                    "timeSec": round((f - f_start) / float(fps), 3),
                    "object": obj.name,
                    "reason": ",".join(sorted(set(clip_viols))),
                })
        frames_out.append({
            "frame": f,
            "timeSec": round((f - f_start) / float(fps), 3),
            "subjects": subjects,
        })

    # Inspect static mesh diagnostics on the detected foreground subjects at start frame
    step_frame(f_start)
    bpy.context.view_layer.update()
    pillow_risks, unassigned_materials = inspect_mesh_diagnostics(
        scene, subject_names=detected_subject_names if detected_subject_names else None
    )

    elapsed = round(time.time() - t0, 3)
    report = {
        "version": "c2v-v5-scene-geometry-ir-v1",
        "engine": "blender",
        "loaderMode": loader_mode,
        "source": args.blend or args.script,
        "width": W,
        "height": H,
        "fps": fps,
        "frameStart": f_start,
        "frameEnd": f_end,
        "floorZ": args.floor_z,
        "probeElapsedSec": elapsed,
        "blenderDiagnostics": {
            "pillowShadingRisks": pillow_risks,
            "unassignedMaterials": unassigned_materials,
            "cameraClipViolations": camera_clip_violations,
        },
        "frames": frames_out,
    }
    with open(args.out, "w", encoding="utf-8") as fp:
        json.dump(report, fp, indent=2)
    print(
        f"BLENDER_IR_PROBE_DONE mode={loader_mode} frames={len(frames_out)} "
        f"elapsed_sec={elapsed} pillow_risks={len(pillow_risks)} unassigned_mats={len(unassigned_materials)}"
    )


if __name__ == "__main__":
    main()
