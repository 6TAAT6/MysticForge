"""项目索引读取错误不得伪装为空列表后进入创建/覆盖路径。"""
import ast
import errno
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from fastapi import HTTPException

class ProjectStorageFailureTests(unittest.TestCase):
    def setUp(self):
        temp=tempfile.TemporaryDirectory();self.addCleanup(temp.cleanup)
        self.file=Path(temp.name)/'projects.json';self.file.write_text('{"projects":[{"id":"existing"}]}')
        tree=ast.parse((Path(__file__).parents[1]/'main.py').read_text())
        node=next(n for n in tree.body if isinstance(n,ast.FunctionDef) and n.name=='load_projects')
        self.env=dict(PROJECTS_PATH=str(self.file),json=json,HTTPException=HTTPException,log_event=lambda *a,**k:None)
        exec(compile(ast.Module(body=[node],type_ignores=[]),'main.py','exec'),self.env)

    def test_io_error_does_not_return_empty_projects(self):
        before=self.file.read_bytes()
        self.env['open']=lambda *a,**k:(_ for _ in ()).throw(OSError(errno.EIO,'private path'))
        with self.assertRaises(HTTPException) as caught:self.env['load_projects']()
        self.assertEqual(caught.exception.status_code,503)
        self.assertEqual(self.file.read_bytes(),before)
        self.assertNotIn('private',caught.exception.detail)

    def test_corrupt_or_invalid_project_structure_is_not_empty(self):
        for payload in ['broken','{"projects":"invalid"}', '{"projects":[{"name":"broken"}]}',
                        '{"projects":[{"id":"existing"},{"name":"broken"}]}']:
            self.file.write_text(payload)
            with self.assertRaises(HTTPException) as caught:self.env['load_projects']()
            self.assertEqual(caught.exception.status_code,503)
            self.assertEqual(self.file.read_text(),payload)

    def test_valid_empty_and_initial_missing_keep_existing_contract(self):
        self.assertEqual(self.env['load_projects'](),[{'id':'existing'}])
        self.file.write_text('{"projects":[]}');self.assertEqual(self.env['load_projects'](),[])
        self.file.unlink();self.assertEqual(self.env['load_projects'](),[])

if __name__=='__main__':unittest.main()
