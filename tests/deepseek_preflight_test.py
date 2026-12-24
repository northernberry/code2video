import importlib.util
from pathlib import Path
import struct
import subprocess
import unittest
import zlib


module_spec = importlib.util.spec_from_file_location('preflight', Path(__file__).resolve().parents[1]/'scripts/deepseek_e0_plan.py')
plan = importlib.util.module_from_spec(module_spec); module_spec.loader.exec_module(plan)


def chunk(tag,data):
    return struct.pack('>I',len(data))+tag+data+struct.pack('>I',zlib.crc32(tag+data))


class PreflightTest(unittest.TestCase):
    def setUp(self):
        self.frame=bytes.fromhex('89504e470d0a1a0a')+chunk(b'IHDR',struct.pack('>IIBBBBB',1,1,8,2,0,0,0))+chunk(b'IDAT',zlib.compress(b'\x00\xff\x00\x00'))+chunk(b'IEND',b'')

    def test_preserves_duplicate_frames(self):
        self.assertEqual(plan.split_frames(self.frame*2,1,1,2),[self.frame,self.frame])

    def test_missing_truncated_changed_dimensions_or_integrity_rejected(self):
        for raw,w,h,n in [(self.frame,1,1,2),(self.frame[:-1],1,1,1),(self.frame,2,1,1),(self.frame[:-1]+b'x',1,1,1)]:
            with self.subTest(w=w,h=h,n=n), self.assertRaises(ValueError):
                plan.split_frames(raw,w,h,n)


if __name__=='__main__':
    unittest.main()
