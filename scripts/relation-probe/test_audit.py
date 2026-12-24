import unittest
from audit import checked, removal, random_reference


class Controls(unittest.TestCase):
    def test_rejection_lost_only_if_every_failure_removed(self):
        self.assertEqual(removal(set(), {1}, 4), (0, 0.0))
        self.assertEqual(removal({2}, {1}, 4), (0, 0.25))
        self.assertEqual(removal({2, 3}, {2}, 4), (0, 0.0))
        self.assertEqual(removal({2, 3}, {2, 3}, 4), (1, 1 / 6))

    def test_one_mask_per_task_even_across_duplicate_failures(self):
        failures = {1: [{"a"}, {"a"}, set()]}
        labels = {1: {"a": "t", "b": "l"}}
        self.assertEqual(random_reference(failures, labels, "t", 2), (1, 0.5))
        self.assertEqual(random_reference(failures, labels, "t", 1), (1, 0.5))
        self.assertEqual(random_reference(failures, labels, "g", 1), (0, 0))

    def test_distinct_tasks_use_independent_masks(self):
        failures = {1: [{"a"}], 2: [{"a"}]}
        labels = {k: {"a": "t", "b": "l"} for k in failures}
        self.assertEqual(random_reference(failures, labels, "t", 2), (1, 0.25))
        self.assertEqual(random_reference(failures, labels, "t", 1), (1, 0.75))

    def test_bad_source_stops(self):
        with self.assertRaises(ValueError):
            checked(b"modified", "0" * 64)


if __name__ == "__main__":
    unittest.main()
