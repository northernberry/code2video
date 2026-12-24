"""Development-only masking of recorded checks. Never execute dataset code."""
import argparse
import ast
from collections import Counter, defaultdict
import csv
import hashlib
import io
from itertools import combinations
import json
from math import comb
from pathlib import Path
import subprocess

REV = "8cf226aa5ddbc0ebdd7a5e3524d3978a204f07b0"
URL = f"https://huggingface.co/datasets/figma-ai/motion-graphics-bench/resolve/{REV}/data"
HASHES = {
    "benchmark": "f1176041e9ecea7fcf407f0bafb73f07e5b3adece984f83de53f585e88fc5913",
    "model_outputs": "ce7a527dcd2231aa8149c1d3bc3bc4cd2eef78ffaa6eab77f9c5ed6f2205b7de",
    "intent": "672bbfa730b8d5f0910b79a06ee15a6df9ed0d469236ff6fec54993221d8d30c",
}
# In this release, each model below has exactly one reviewed setting.
RESERVED = {"claude-sonnet-5", "gemini-3.1-pro-preview", "gemma-4-31b-it", "gpt-5.5"}
MASKS = {"joint_only": "gtb", "including_mixed": "gtbGTB"}


def require(ok, why):
    if not ok:
        raise ValueError(why)


def checked(data, expected):
    require(hashlib.sha256(data).hexdigest() == expected, "Input hash mismatch")
    return data


def table(name, root):
    import pyarrow as pa
    import pyarrow.parquet as pq
    rel = f"{name}/test-00000-of-00001.parquet"
    if root is None:
        data = subprocess.check_output([
            "curl", "-q", "-fsSL", "--max-time", "45", "--max-filesize", "33500000",
            "--proto", "=https", f"{URL}/{rel}"])
    else:
        data = (root / rel).read_bytes()
    return pq.ParquetFile(pa.BufferReader(checked(data, HASHES[name])))


def audit_units(dataset):
    raw = checked(Path(__file__).with_name("intent.csv").read_bytes(), HASHES["intent"])
    entries = list(csv.DictReader(io.StringIO(raw.decode())))
    tags = {r["animation_id"]: r["labels_by_definition"] for r in entries}
    units = {}
    for record in dataset.read(columns=["animation_id", "verification_program"]).to_pylist():
        key = record["animation_id"]
        tree = ast.parse(record["verification_program"])
        names = [f.name for f in tree.body if isinstance(f, ast.FunctionDef) and f.name.startswith("ver_")]
        require(key not in units and len(set(names)) == len(names) and set(tags[key]) <= set("lLgtbGTBx"), key)
        units[key] = dict(zip(names, tags[key], strict=True))
    require(len(entries) == len(units) == 100 and sum(map(len, units.values())) == 714, "Bad task population")
    return units


def removal(failed, masked, n):
    # Losing a rejection requires hiding ALL failed checks. Hypergeometric expectation.
    f, k = len(failed), len(masked)
    if not f:
        return 0, 0.0
    return int(failed <= masked), comb(k, f) / comb(n, f)


def random_reference(by_task, units, codes, observed):
    """Exact count distribution. One shared draw per task, not one per clip."""
    dist = {0: 1}
    for key, failed_sets in by_task.items():
        labels = units[key]
        size = sum(v in codes for v in labels.values())
        freq = Counter(sum(bool(f) and f.issubset(subset) for f in failed_sets)
                       for subset in combinations(labels, size))
        new = Counter()
        for a, na in dist.items():
            for b, nb in freq.items():
                new[a + b] += na * nb
        dist = new
    total = sum(dist.values())
    mean = sum(v * n for v, n in dist.items()) / total
    return mean, sum(n for v, n in dist.items() if v >= observed) / total


def results(dataset, units):
    stats, counts, settings = defaultdict(Counter), Counter(), defaultdict(set)
    examples = defaultdict(set)
    by_task = defaultdict(lambda: defaultdict(list))
    outcomes = Counter()
    cols = ["animation_id", "model_id", "reasoning_effort", "output_usage", "human_decision",
            "verification_decision", "passed_checks", "failed_checks"]
    for batch in dataset.iter_batches(columns=cols, batch_size=1500):
        for row in batch.to_pylist():
            if row["output_usage"] != "human_labeling":
                continue
            h = row["human_decision"]
            if h not in {"approve", "reject"}:
                counts["ambiguous"] += 1
                continue
            if row["verification_decision"] is None:
                counts["unscored"] += 1
                continue
            key, model = row["animation_id"], row["model_id"]
            settings[model].add(row["reasoning_effort"])
            labels = units[key]
            yes, no = row["passed_checks"], row["failed_checks"]
            require(yes is not None and no is not None and len(yes) + len(no) == len(labels)
                    and set(yes + no) == set(labels) and (not no) == row["verification_decision"], key)
            part = "paper_balanced" if model in RESERVED else "construction"
            by_task[part, h][key].append(set(no))
            stats[part, h]["n"] += 1
            stats[part, h]["original_flags"] += int(bool(no))
            for mode, codes in MASKS.items():
                cut = {name for name, tag in labels.items() if tag in codes}
                lost, expected = removal(set(no), cut, len(labels))
                totals = stats[part, h]
                totals[mode + "_lost"] += lost
                totals[mode + "_random_mean"] += expected
                if lost:
                    examples[part, h, mode].add(key)
                if mode == "joint_only" and lost:
                    outcomes[part, h, key, tuple(sorted(no))] += 1
    require(all(len(settings[m]) == 1 for m in RESERVED), "Check the four reserved settings")
    require(counts == {"ambiguous": 31, "unscored": 184}, "Review exclusions changed")
    require({k: v["n"] for k, v in stats.items()} == {("construction", "approve"): 410,
            ("construction", "reject"): 1175, ("paper_balanced", "approve"): 90,
            ("paper_balanced", "reject"): 90}, "Unexpected split")
    for group, st in stats.items():
        for mode, codes in MASKS.items():
            mean, tail = random_reference(by_task[group], units, codes, st[mode + "_lost"])
            require(abs(mean - st[mode + "_random_mean"]) < 1e-8, "Random controls disagree")
            st[mode + "_random_at_least_observed"] = tail
        # Post hoc: two of the lost rejections check one moving limb against
        # its own starting cap. What if that is an intra-object measurement?
        if group[0] == "paper_balanced":
            reduced = {k: labels.copy() for k, labels in units.items()}
            reduced["11036919"]["ver_shoulders_are_the_hinges"] = "l"
            losses = sum(bool(f) and all(reduced[k][n] in MASKS["joint_only"] for n in f)
                         for k, records in by_task[group].items() for f in records)
            st["sensitivity_hinge_as_local_lost"] = losses
            st["sensitivity_hinge_as_local_random_mean"] = random_reference(
                by_task[group], reduced, MASKS["joint_only"], losses)[0]
    return {"excluded": dict(counts), "groups": {
        part + "/" + h: {**{k: float(f"{n:.8g}") if isinstance(n, float) else n for k, n in st.items()},
                      **{m + "_tasks_with_loss": len(examples[part, h, m]) for m in MASKS}}
        for (part, h), st in stats.items()},
        "joint_only_losses": [[*key, value] for key, value in sorted(outcomes.items())]}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    source = parser.add_mutually_exclusive_group(required=True)
    source.add_argument("--data", type=Path, help="Directory containing benchmark/ and model_outputs/")
    source.add_argument("--fetch", action="store_true", help="Read the two pinned public tables in memory")
    parser.add_argument("--map", action="store_true", help="List the check-to-label mapping instead of scoring")
    args = parser.parse_args()
    units = audit_units(table("benchmark", args.data))
    if args.map:
        for task, checks in sorted(units.items(), key=lambda x: int(x[0])):
            for name, tag in checks.items():
                print(task, name, tag)
        return
    data = results(table("model_outputs", args.data), units)
    data["checks"] = Counter(c for checks in units.values() for c in checks.values())
    data["task_counts"] = {key: sum(any(c in codes for c in checks.values()) for checks in units.values())
        for key, codes in {**MASKS, "space": "gbGB", "time": "tbTB", "unmapped": "x"}.items()}
    print(json.dumps(data, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
