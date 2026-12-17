"""使用合成模型 HTTP 服务验证独立工作流，不调用真实模型。"""

import dataclasses
import hashlib
import http.client
import http.server
import json
import os
from pathlib import Path
import sys
import tempfile
import threading
import time
import types
import unittest
from urllib.parse import quote
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts"))
from workflow_backend import APIError, WorkflowAPI, WorkflowConfig, WorkflowService, ProviderError, parse_provider_response, canonical_result, dispatch


class SyntheticProvider(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.requests.append((self.path, json.loads(body)))
        if self.server.release is not None:
            self.server.release.wait(timeout=5)
        self.send_response(self.server.reply_status)
        self.send_header("Content-Type", self.server.reply_type)
        if self.server.reply_status == 302:
            self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/credential-target")
        self.send_header("Content-Length", str(len(self.server.reply_body)))
        self.end_headers()
        try:
            chunks = getattr(self.server, 'reply_chunks', None)
            if chunks:
                for index, chunk in enumerate(chunks):
                    self.wfile.write(chunk)
                    self.wfile.flush()
                    if index == 0:
                        self.server.first_chunk.set()
                        self.server.stream_release.wait(timeout=5)
            else:
                self.wfile.write(self.server.reply_body)
        except (BrokenPipeError, ConnectionResetError):
            pass


class APIHandler(WorkflowAPI, http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_GET(self):
        if not self.handle_workflow_get():
            self.send_error(404)

    def do_POST(self):
        if not self.handle_workflow_post():
            self.send_error(404)


def completed_sse(text):
    events = [
        {"type": "response.output_text.delta", "delta": text[:2]},
        {"type": "response.output_text.delta", "delta": text[2:]},
        {"type": "response.completed", "response": {"status": "completed", "output": [
            {"type": "message", "content": [{"type": "output_text", "text": text}]},
        ]}},
    ]
    return "".join("data: " + json.dumps(event, ensure_ascii=False) + "\n\n" for event in events).encode()


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory(prefix="workflow-test-")
        rules = Path(self.temporary.name)
        (rules / "common.md").write_text("合成共同格式规则", encoding="utf-8")
        stages = ["synopsis", "characters", "outline", "script", "score", "quality"]
        for stage in stages:
            (rules / f"{stage}.md").write_text(f"合成阶段规则：{stage}", encoding="utf-8")
        (rules / "manifest.json").write_text(json.dumps({"common": ["common.md"], "stages": {stage: [f"{stage}.md"] for stage in stages}}))
        self.provider = http.server.ThreadingHTTPServer(("127.0.0.1", 0), SyntheticProvider)
        self.provider.requests = []
        self.provider.release = None
        self.provider.reply_status = 200
        self.provider.reply_type = "text/event-stream"
        self.provider.reply_body = completed_sse("# 故事梗概\n\n这是一段合成测试正文。")
        threading.Thread(target=self.provider.serve_forever, daemon=True).start()
        self.config = WorkflowConfig(
            api_key="synthetic-provider-key", base_url=f"http://127.0.0.1:{self.provider.server_port}/v1",
            model="synthetic-model", api_mode="codex_responses", access_code="synthetic-access-code",
            rules_dir=rules, timeout_seconds=3, daily_limit=30,
        )
        self.api = http.server.ThreadingHTTPServer(("127.0.0.1", 0), APIHandler)
        self.api.workflow_service = WorkflowService(self.config)
        threading.Thread(target=self.api.serve_forever, daemon=True).start()
        self.origin = f"http://127.0.0.1:{self.api.server_port}"

    def tearDown(self):
        if getattr(self.provider, 'stream_release', None) is not None:
            self.provider.stream_release.set()
        if self.provider.release is not None:
            self.provider.release.set()
        self.api.shutdown()
        self.api.server_close()
        self.provider.shutdown()
        self.provider.server_close()
        self.temporary.cleanup()

    def request(self, path, method="GET", payload=None, cookie=None, origin=True, raw=None, declared_length=None):
        connection = http.client.HTTPConnection("127.0.0.1", self.api.server_port, timeout=5)
        headers = {}
        if cookie:
            headers["Cookie"] = cookie
        if method == "POST":
            headers["Content-Type"] = "application/json"
            if origin is True:
                headers["Origin"] = self.origin
            elif isinstance(origin, str):
                headers["Origin"] = origin
        body = raw if raw is not None else json.dumps(payload).encode() if payload is not None else None
        if declared_length is not None:
            headers["Content-Length"] = str(declared_length)
        connection.request(method, path, body=body, headers=headers)
        response = connection.getresponse()
        content = response.read()
        result = json.loads(content)
        response_headers = dict(response.getheaders())
        connection.close()
        self.assertEqual(response_headers.get("Cache-Control"), "no-store")
        self.assertNotIn("synthetic-provider-key", content.decode())
        return response.status, result, response_headers

    def login(self):
        status, body, headers = self.request("/api/workflow/auth", "POST", {"code": self.config.access_code})
        self.assertEqual(status, 200)
        cookie = headers["Set-Cookie"]
        self.assertIn("HttpOnly", cookie)
        self.assertIn("SameSite=Strict", cookie)
        return cookie.split(";", 1)[0]

    def upload(self, raw=b'complete file', filename='novel.txt', cookie=None, origin=True, declared_length=None, content_type='application/octet-stream'):
        connection = http.client.HTTPConnection('127.0.0.1', self.api.server_port, timeout=5)
        headers = {'Content-Type': content_type, 'X-File-Name': filename}
        if cookie:
            headers['Cookie'] = cookie
        if origin:
            headers['Origin'] = self.origin if origin is True else origin
        if declared_length is not None:
            headers['Content-Length'] = str(declared_length)
        connection.request('POST', '/api/workflow/import-file', body=raw, headers=headers)
        response = connection.getresponse()
        body = json.loads(response.read())
        connection.close()
        return response.status, body

    def job_payload(self, stage="synopsis", mode="novel"):
        return {"stage": stage, "mode": mode, "projectId": "test-project", "title": "合成项目", "source": "合成小说原文。", "sourceConfirmed": True,
                "documents": {}, "settings": {"episodeCount": 12, "episodeMinutes": 2, "genre": "都市"}}

    def wait_job(self, job_id, cookie):
        deadline = time.monotonic() + 4
        while time.monotonic() < deadline:
            status, job, _ = self.request("/api/workflow/jobs/" + job_id, cookie=cookie)
            self.assertEqual(status, 200)
            if job["status"] in {"completed", "failed"}:
                return job
            time.sleep(0.01)
        self.fail("合成任务未在限定时间内结束")

    def test_all_creation_stages_publish_real_preview_before_provider_finishes(self):
        cookie = self.login()
        for stage in ['synopsis', 'characters', 'outline', 'script']:
            with self.subTest(stage=stage):
                prefix = ('data: ' + json.dumps({'type': 'response.output_text.delta', 'delta': '正在生成的中文正文'}, ensure_ascii=False) + '\r\n\r\n').encode()
                self.provider.reply_chunks = [prefix, completed_sse('正在生成的中文正文，完整结尾。')]
                self.provider.reply_body = b''.join(self.provider.reply_chunks)
                self.provider.first_chunk = threading.Event()
                self.provider.stream_release = threading.Event()
                payload = self.job_payload(stage)
                payload['settings']['episodeCount'] = 1
                payload['documents'] = {key: {'text': '已确认上游内容', 'status': 'confirmed'}
                                        for key in ['synopsis', 'characters', 'outline', 'script'][:['synopsis', 'characters', 'outline', 'script'].index(stage)]}
                job = self.request('/api/workflow/jobs', 'POST', payload, cookie)[1]
                self.assertTrue(self.provider.first_chunk.wait(1))
                deadline = time.monotonic() + 1
                snapshot = {}
                while time.monotonic() < deadline:
                    snapshot = self.request('/api/workflow/jobs/' + job['id'], cookie=cookie)[1]
                    if snapshot.get('preview', {}).get('text'):
                        break
                    time.sleep(0.01)
                self.assertEqual(snapshot.get('preview', {}).get('text'), '正在生成的中文正文')
                self.assertEqual(snapshot['status'], 'running')
                self.assertNotIn('text', snapshot)
                self.assertEqual(snapshot['preview']['kind'], 'result')
                sequence = snapshot['preview']['sequence']
                unchanged = self.request('/api/workflow/jobs/' + job['id'] + '?afterPreview=' + str(sequence), cookie=cookie)[1]
                self.assertNotIn('preview', unchanged)
                self.assertEqual(self.request('/api/workflow/jobs/' + job['id'], cookie=self.login())[0], 404)
                self.provider.stream_release.set()
                done = self.wait_job(job['id'], cookie)
                self.assertEqual(done['status'], 'completed')
                self.assertEqual(done['text'], '正在生成的中文正文，完整结尾。')

    def test_failed_stream_keeps_preview_without_publishing_completed_text(self):
        cookie = self.login()
        delta = {'type': 'response.output_text.delta', 'delta': '已经收到但尚未完成的正文'}
        terminal = {'type': 'response.incomplete', 'response': {'status': 'incomplete', 'incomplete_details': {'reason': 'max_output_tokens'}}}
        self.provider.reply_body = ''.join('data: ' + json.dumps(event) + '\n\n' for event in [delta, terminal]).encode()
        job = self.request('/api/workflow/jobs', 'POST', self.job_payload(), cookie)[1]
        failed = self.wait_job(job['id'], cookie)
        self.assertEqual(failed['status'], 'failed')
        self.assertNotIn('text', failed)
        self.assertEqual(failed['preview']['text'], '已经收到但尚未完成的正文')
        self.assertEqual(self.request('/api/workflow/jobs/' + job['id'], cookie=cookie)[1]['preview'], failed['preview'])

    def test_preview_sequence_query_rejects_invalid_values_without_losing_owner_boundary(self):
        cookie = self.login()
        job = self.request('/api/workflow/jobs', 'POST', self.job_payload(), cookie)[1]
        self.wait_job(job['id'], cookie)
        for query in ['afterPreview=-1', 'afterPreview=x', 'afterPreview=', 'afterPreview=9007199254740992',
                      'afterPreview=1&afterPreview=2', '&'.join('x=' + str(i) for i in range(17))]:
            with self.subTest(query=query):
                self.assertEqual(self.request('/api/workflow/jobs/' + job['id'] + '?' + query, cookie=cookie)[0], 400)
        other = self.login()
        self.assertEqual(self.request('/api/workflow/jobs/' + job['id'] + '?afterPreview=0', cookie=other)[0], 404)
        self.assertIn('preview', self.request('/api/workflow/jobs/' + job['id'] + '?afterPreview=9007199254740991', cookie=cookie)[1])

    def test_status_discloses_only_public_fields(self):
        status, body, _ = self.request("/api/workflow/status")
        self.assertEqual(status, 200)
        self.assertEqual(body, {"enabled": True, "model": "synthetic-model", "authenticated": False, "directAccess": False})
        self.api.workflow_service = WorkflowService(dataclasses.replace(self.config, api_key=""))
        self.assertFalse(self.request("/api/workflow/status")[1]["enabled"])

    def test_direct_access_is_opt_in_and_zero_daily_limit_is_preserved(self):
        with mock.patch.dict(os.environ, {}, clear=True):
            config = WorkflowConfig.from_env()
            self.assertFalse(config.direct_access)
            self.assertEqual(config.daily_limit, 30)
            for value in ["true", "yes", "0", ""]:
                os.environ["WORKFLOW_DIRECT_ACCESS"] = value
                self.assertFalse(WorkflowConfig.from_env().direct_access)
            os.environ.update(WORKFLOW_DIRECT_ACCESS="1", WORKFLOW_DAILY_LIMIT="0", WORKFLOW_TIMEOUT_SECONDS="0")
            config = WorkflowConfig.from_env()
            self.assertTrue(config.direct_access)
            self.assertEqual(config.daily_limit, 0)
            self.assertEqual(config.timeout_seconds, 180)
            for value in ["-1", "1001", "invalid"]:
                os.environ["WORKFLOW_DAILY_LIMIT"] = value
                self.assertEqual(WorkflowConfig.from_env().daily_limit, 30)

    def enable_direct_access(self, **overrides):
        self.api.workflow_service = WorkflowService(dataclasses.replace(self.config, direct_access=True, access_code="", **overrides))

    def direct_session(self, cookie=None):
        status, body, headers = self.request("/api/workflow/session", "POST", {}, cookie=cookie)
        self.assertEqual(status, 200)
        self.assertEqual(body, {"enabled": True, "model": "synthetic-model", "authenticated": True, "directAccess": True})
        if cookie:
            self.assertNotIn("Set-Cookie", headers)
            return cookie
        value = headers["Set-Cookie"]
        self.assertIn("HttpOnly", value)
        self.assertIn("SameSite=Strict", value)
        return value.split(";", 1)[0]

    def test_direct_sessions_preserve_valid_cookies_and_isolate_browsers(self):
        self.enable_direct_access()
        status, body, headers = self.request("/api/workflow/status")
        self.assertTrue(body["enabled"])
        self.assertTrue(body["directAccess"])
        self.assertFalse(body["authenticated"])
        self.assertNotIn("Set-Cookie", headers)
        first = self.direct_session()
        self.assertEqual(self.direct_session(first), first)
        second = self.direct_session()
        self.assertNotEqual(first, second)
        status, job, _ = self.request("/api/workflow/jobs", "POST", self.job_payload(), first)
        self.assertEqual(status, 202)
        self.assertEqual(self.wait_job(job["id"], first)["status"], "completed")
        self.assertEqual(self.request("/api/workflow/jobs/" + job["id"], cookie=second)[0], 404)
        self.assertEqual(len(self.api.workflow_service.sessions), 2)
        self.assertEqual(self.request("/api/workflow/auth", "POST", {"code": ""})[0], 401)

    def test_direct_session_keeps_origin_configuration_and_body_boundaries(self):
        self.assertEqual(self.request("/api/workflow/session", "POST", {})[0], 403)
        self.enable_direct_access()
        for origin in [False, "null", "https://attacker.example"]:
            status, _, headers = self.request("/api/workflow/session", "POST", {}, origin=origin)
            self.assertEqual(status, 403)
            self.assertNotIn("Set-Cookie", headers)
        status, body, _ = self.request("/api/workflow/jobs", "POST", self.job_payload())
        self.assertEqual(status, 401)
        self.assertNotIn("访问码", body["error"])
        cookie = self.direct_session()
        self.assertEqual(self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie, origin="https://attacker.example")[0], 403)
        self.assertEqual(self.request("/api/workflow/session", "POST", {"owner": "other"})[0], 400)
        self.enable_direct_access(api_key="")
        status, _, headers = self.request("/api/workflow/session", "POST", {})
        self.assertEqual(status, 503)
        self.assertNotIn("Set-Cookie", headers)
        self.assertEqual(self.provider.requests, [])

    def test_direct_access_retains_concurrency_and_unlimited_daily_jobs(self):
        self.enable_direct_access(daily_limit=0)
        cookie = self.direct_session()
        self.provider.release = threading.Event()
        status, job, _ = self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie)
        self.assertEqual(status, 202)
        self.assertEqual(self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie)[0], 429)
        self.provider.release.set()
        self.assertEqual(self.wait_job(job["id"], cookie)["status"], "completed")
        self.api.workflow_service.daily_count = 10000
        status, job, _ = self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie)
        self.assertEqual(status, 202)
        self.assertEqual(self.wait_job(job["id"], cookie)["status"], "completed")
        self.assertEqual(len(self.provider.requests), 2)

    def test_expired_direct_session_is_replaced_and_session_cap_is_kept(self):
        self.enable_direct_access()
        cookie = self.direct_session()
        service = self.api.workflow_service
        status, job, _ = self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie)
        self.assertEqual(status, 202)
        self.assertEqual(self.wait_job(job["id"], cookie)["status"], "completed")
        owner = service.session(cookie)
        service.sessions[owner] = time.monotonic() - 1
        status, body, headers = self.request("/api/workflow/session", "POST", {}, cookie=cookie)
        self.assertEqual(status, 200)
        self.assertTrue(body["authenticated"])
        replacement = headers["Set-Cookie"].split(";", 1)[0]
        self.assertNotEqual(replacement, cookie)
        self.assertEqual(len(service.sessions), 1)
        self.assertEqual(self.request("/api/workflow/jobs/" + job["id"], cookie=cookie)[0], 401)
        self.assertEqual(self.request("/api/workflow/jobs/" + job["id"], cookie=replacement)[0], 404)
        service.sessions.update({f"synthetic-owner-{index}": time.monotonic() + 60 for index in range(255)})
        status, body, headers = self.request("/api/workflow/session", "POST", {})
        self.assertEqual(status, 429)
        self.assertEqual(body["code"], "session_limit")
        self.assertNotIn("Set-Cookie", headers)
        self.assertEqual(self.direct_session(replacement), replacement)

    def test_authentication_origin_and_logout_boundaries(self):
        for origin in [False, "null", "https://attacker.example"]:
            self.assertEqual(self.request("/api/workflow/auth", "POST", {"code": self.config.access_code}, origin=origin)[0], 403)
        self.assertEqual(self.request("/api/workflow/auth", "POST", {"code": "wrong"})[0], 401)
        self.assertEqual(self.request("/api/workflow/jobs", "POST", self.job_payload())[0], 401)
        cookie = self.login()
        self.assertTrue(self.request("/api/workflow/status", cookie=cookie)[1]["authenticated"])
        self.assertEqual(self.request("/api/workflow/logout", "POST", {}, cookie=cookie)[0], 200)
        self.assertFalse(self.request("/api/workflow/status", cookie=cookie)[1]["authenticated"])

    def test_stage_gates_and_payload_limits_do_not_call_provider(self):
        cookie = self.login()
        payload = self.job_payload("characters")
        self.assertEqual(self.request("/api/workflow/jobs", "POST", payload, cookie)[0], 400)
        payload = self.job_payload()
        payload["sourceConfirmed"] = False
        self.assertEqual(self.request("/api/workflow/jobs", "POST", payload, cookie)[0], 400)
        payload["sourceConfirmed"] = True
        payload = self.job_payload()
        payload["systemPrompt"] = "任意系统提示词"
        self.assertEqual(self.request("/api/workflow/jobs", "POST", payload, cookie)[0], 400)
        self.assertEqual(self.request("/api/workflow/jobs", "POST", cookie=cookie, raw=b"", declared_length=128 * 1024 * 1024 + 1)[0], 413)
        self.assertEqual(self.provider.requests, [])

    def test_job_ownership_and_exact_stage_rule_loading(self):
        cookie = self.login()
        other_cookie = self.login()
        status, job, _ = self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie)
        self.assertEqual(status, 202)
        result = self.wait_job(job["id"], cookie)
        self.assertEqual(result["status"], "completed")
        self.assertEqual(result["text"], "# 故事梗概\n\n这是一段合成测试正文。")
        self.assertEqual(self.request("/api/workflow/jobs/" + job["id"], cookie=other_cookie)[0], 404)
        path, sent = self.provider.requests[0]
        self.assertEqual(path, "/v1/responses")
        self.assertEqual(sent["model"], self.config.model)
        self.assertFalse(sent["store"])
        self.assertIn("合成阶段规则：synopsis", sent["instructions"])
        self.assertNotIn("合成阶段规则：script", sent["instructions"])
        self.assertLessEqual(sent["max_output_tokens"], 12000)
        self.assertEqual(len(self.provider.requests), 1)

    def test_long_input_http_processes_every_character_and_reports_progress(self):
        cookie = self.login()
        payload = self.job_payload()
        source = "开头证据\n" + "完整原文，不得遗漏。\n" * 11000 + "尾部关键证据-END"
        self.assertGreater(len(source), 100000)
        payload["source"] = source
        status, job, _ = self.request("/api/workflow/jobs", "POST", payload, cookie)
        self.assertEqual(status, 202)
        result = self.wait_job(job["id"], cookie)
        self.assertEqual(result["status"], "completed")
        contexts = [json.loads(sent["input"][0]["content"][0]["text"]) for _, sent in self.provider.requests]
        leaves = [context for context in contexts if context.get("processing", {}).get("operation") == "analyze_chunk"]
        self.assertEqual("".join(leaf["source"] for leaf in leaves), source)
        self.assertTrue(any("尾部关键证据-END" in leaf["source"] for leaf in leaves))
        self.assertEqual(result["progress"]["current"], result["progress"]["total"])
        self.assertGreater(result["progress"]["total"], 1)

    def test_long_input_chunk_failure_remains_failed_without_partial_text(self):
        cookie = self.login()
        payload = self.job_payload()
        payload['source'] = '原文' * 60000
        with mock.patch('workflow_backend.call_provider', side_effect=['合成第一段摘要', ProviderError('合成第二段失败')]):
            status, job, _ = self.request('/api/workflow/jobs', 'POST', payload, cookie)
            self.assertEqual(status, 202)
            result = self.wait_job(job['id'], cookie)
        self.assertEqual(result['status'], 'failed')
        self.assertNotIn('text', result)
        self.assertLess(result['progress']['current'], result['progress']['total'])

    def test_independent_review_and_canonical_score(self):
        dimensions = [{"id": key, "score": 5, "evidence": "具体证据", "suggestion": "修改建议"} for key in ["plot", "hook", "character", "relationship", "genre"]]
        self.provider.reply_body = completed_sse(json.dumps({"summary": "合成评分", "dimensions": dimensions, "overall": 8.2}))
        cookie = self.login()
        payload = self.job_payload("score", "review")
        payload["documents"] = {"script": {"text": "已确认剧本", "status": "confirmed"}}
        status, job, _ = self.request("/api/workflow/jobs", "POST", payload, cookie)
        self.assertEqual(status, 202)
        result = self.wait_job(job["id"], cookie)
        self.assertEqual(result["status"], "completed")
        score = json.loads(result["text"])
        self.assertEqual(score["overall"], 8.2)
        self.assertEqual([item["id"] for item in score["dimensions"]], ["hook", "genre", "character", "relationship", "plot"])
        payload["stage"] = "synopsis"
        self.assertEqual(self.request("/api/workflow/jobs", "POST", payload, cookie)[0], 400)

    def test_invalid_score_is_failed_and_quality_requires_valid_json(self):
        cookie = self.login()
        payload = self.job_payload("score", "review")
        payload["documents"] = {"script": {"text": "已确认剧本", "status": "confirmed"}}
        self.provider.reply_body = completed_sse('{"summary":"错误评分","dimensions":[]}')
        job = self.request("/api/workflow/jobs", "POST", payload, cookie)[1]
        self.assertEqual(self.wait_job(job["id"], cookie)["status"], "failed")
        payload["stage"] = "quality"
        self.provider.reply_body = completed_sse('{"summary":"AI审阅未发现明确问题","issues":[],"scope":"已提供剧本正文","verdict":"pass","coverage":["A 故事与主题","B 人物"],"incomplete":false}')
        job = self.request("/api/workflow/jobs", "POST", payload, cookie)[1]
        quality = json.loads(self.wait_job(job["id"], cookie)["text"])
        self.assertEqual(quality["issues"], [])
        self.assertEqual(quality["scope"], "已提供剧本正文")
        self.assertEqual(quality["verdict"], "pass")
        self.assertFalse(quality["incomplete"])

    def test_invalid_field_types_and_unpaired_unicode_are_rejected(self):
        cookie = self.login()
        for key, value in [("stage", []), ("mode", {}), ("source", "\ud800")]:
            payload = self.job_payload()
            payload[key] = value
            self.assertEqual(self.request("/api/workflow/jobs", "POST", payload, cookie)[0], 400)
        self.assertEqual(self.request("/api/workflow/auth", "POST", {"code": "\ud800"})[0], 401)

    def test_index_endpoint_requires_auth_and_has_its_own_body_limit(self):
        self.assertEqual(self.request("/api/workflow/index", "POST", {"text": "第一章"})[0], 401)
        cookie = self.login()
        self.assertEqual(self.request("/api/workflow/index", "POST", {}, cookie=cookie, raw=b"", declared_length=128 * 1024 * 1024 + 1)[0], 413)
        self.assertEqual(self.request("/api/workflow/index", "POST", {"text": "正文", "url": "https://example.com"}, cookie)[0], 400)
        self.assertEqual(self.provider.requests, [])

    def test_index_endpoint_uses_native_rules_without_model_call(self):
        cookie = self.login()
        source = "第一章 开始\n" + "  风吹过树梢，主角停下脚步。\n" * 12 + "第二章 转折\n" + "雨点打在窗沿，故事继续展开。\n" * 12
        status, indexed, _ = self.request("/api/workflow/index", "POST", {"text": source}, cookie)
        self.assertEqual(status, 200)
        self.assertEqual([chapter["title"] for chapter in indexed["chapters"]], ["第一章 开始", "第二章 转折"])
        self.assertTrue(indexed["chapters"][0]["body"].startswith("  风吹过树梢，主角停下脚步。\n"))
        self.assertEqual(indexed["sourceSha256"], hashlib.sha256(source.encode()).hexdigest())
        self.assertEqual(self.provider.requests, [])
        self.assertEqual(self.api.workflow_service.daily_count, 0)

    def test_index_accepts_script_and_outline_sources_without_losing_headers(self):
        cookie = self.login()
        source = '前言\n第1集 起点\n人物：甲\n第2集 结尾\n完整尾部\n'
        for kind in ['script', 'outline']:
            status, indexed, _ = self.request('/api/workflow/index', 'POST', {'text': source, 'sourceKind': kind}, cookie)
            self.assertEqual(status, 200)
            self.assertEqual(''.join(chapter['body'] for chapter in indexed['chapters']), source)
        self.assertEqual(self.provider.requests, [])

    def test_file_upload_keeps_auth_origin_raw_body_and_resource_boundaries(self):
        calls = []
        class SyntheticFileError(ValueError):
            pass
        def extract(name, raw):
            calls.append((name, raw))
            return {'name': name, 'text': '完整导入原文', 'format': 'txt', 'warnings': []}
        module = types.SimpleNamespace(extract_file=extract, FileImportError=SyntheticFileError, MAX_FILE_BYTES=128 * 1024 * 1024)
        with mock.patch.dict(sys.modules, workflow_files=module):
            self.assertEqual(self.upload()[0], 401)
            cookie = self.login()
            self.assertEqual(self.upload(cookie=cookie, origin='https://attacker.example')[0], 403)
            self.assertEqual(self.upload(cookie=cookie, filename='%ZZ.txt')[0], 400)
            self.assertEqual(self.upload(cookie=cookie, filename='%FF.txt')[0], 400)
            self.assertEqual(self.upload(cookie=cookie, filename='bad%00.txt')[0], 400)
            self.assertEqual(self.upload(cookie=cookie, content_type='text/plain')[0], 415)
            self.assertEqual(self.upload(cookie=cookie, raw=b'', declared_length=128 * 1024 * 1024 + 1)[0], 413)
            self.assertEqual(calls, [])
            status, result = self.upload(b'raw complete content', quote('../目录/原稿.txt'), cookie)
            self.assertEqual(status, 200)
            self.assertEqual(calls, [('原稿.txt', b'raw complete content')])
            self.assertEqual(result['text'], '完整导入原文')
            self.api.workflow_service.index_lock.acquire()
            try:
                self.assertEqual(self.upload(cookie=cookie)[0], 429)
            finally:
                self.api.workflow_service.index_lock.release()
        self.assertEqual(self.provider.requests, [])

    def test_real_text_file_import_and_index_preserve_long_tail(self):
        cookie = self.login()
        source = '完整稿件\n' + '场景行动与台词\n' * 15000 + '尾部绝不丢失-END'
        self.assertGreater(len(source), 100000)
        status, imported = self.upload(source.encode('utf-8'), quote('长篇剧本.txt'), cookie)
        self.assertEqual(status, 200)
        self.assertEqual(imported['text'], source)
        status, indexed, _ = self.request('/api/workflow/index', 'POST', {'text': imported['text'], 'sourceKind': 'script'}, cookie)
        self.assertEqual(status, 200)
        self.assertEqual(''.join(chapter['body'] for chapter in indexed['chapters']), source)
        self.assertEqual(self.provider.requests, [])

    def test_upload_read_failure_has_safe_error_and_releases_import_lock(self):
        module = types.SimpleNamespace(extract_file=mock.Mock(), FileImportError=ValueError, MAX_FILE_BYTES=128 * 1024 * 1024)
        service = self.api.workflow_service
        handler = types.SimpleNamespace(headers={'Content-Type': 'application/octet-stream', 'X-File-Name': 'test.txt', 'Content-Length': '10'},
                                        rfile=types.SimpleNamespace(read=mock.Mock(side_effect=TimeoutError('PRIVATE_IO_ERROR'))),
                                        _workflow_json=mock.Mock())
        with mock.patch.dict(sys.modules, workflow_files=module), self.assertRaises(APIError) as error:
            WorkflowAPI._workflow_import_file(handler, service)
        self.assertEqual(error.exception.status, 400)
        self.assertEqual(error.exception.code, 'incomplete_file')
        self.assertNotIn('PRIVATE_IO_ERROR', error.exception.message)
        self.assertFalse(service.index_lock.locked())
        module.extract_file.assert_not_called()

    def test_concurrency_and_daily_budget(self):
        self.provider.release = threading.Event()
        first, second, third = self.login(), self.login(), self.login()
        one = self.request("/api/workflow/jobs", "POST", self.job_payload(), first)
        self.assertEqual(one[0], 202)
        self.assertEqual(self.request("/api/workflow/jobs", "POST", self.job_payload(), first)[0], 429)
        two = self.request("/api/workflow/jobs", "POST", self.job_payload(), second)
        self.assertEqual(two[0], 202)
        self.assertEqual(self.request("/api/workflow/jobs", "POST", self.job_payload(), third)[0], 429)
        self.provider.release.set()
        self.wait_job(one[1]["id"], first)
        self.wait_job(two[1]["id"], second)
        self.api.workflow_service.config = dataclasses.replace(self.config, daily_limit=2)
        self.assertEqual(self.request("/api/workflow/jobs", "POST", self.job_payload(), first)[0], 429)

    def test_provider_redirect_is_not_followed_and_errors_are_redacted(self):
        self.provider.reply_status = 302
        self.provider.reply_body = b"synthetic-provider-key PRIVATE_SOURCE_SENTINEL"
        cookie = self.login()
        job = self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie)[1]
        result = self.wait_job(job["id"], cookie)
        self.assertEqual(result["status"], "failed")
        self.assertNotIn("PRIVATE_SOURCE_SENTINEL", result["error"])
        self.assertEqual(len(self.provider.requests), 1)

    def test_unpaired_unicode_output_is_failed_and_readable(self):
        self.api.workflow_service.config = dataclasses.replace(self.config, api_mode="chat_completions")
        self.provider.reply_type = "application/json"
        cookie = self.login()
        invalid_text = "\ud800 PRIVATE_OUTPUT_SENTINEL"
        score = {"summary": invalid_text, "overall": 8.0, "dimensions": [
            {"id": key, "score": 8.0, "evidence": "合成证据", "suggestion": "合成建议"}
            for key in ["hook", "genre", "character", "relationship", "plot"]
        ]}
        for stage, content in [("synopsis", invalid_text), ("score", json.dumps(score))]:
            with self.subTest(stage=stage):
                payload = self.job_payload(stage, "review" if stage == "score" else "novel")
                if stage == "score":
                    payload["documents"] = {"script": {"text": "已确认合成剧本", "status": "confirmed"}}
                self.provider.reply_body = json.dumps({"choices": [{"message": {"content": content}, "finish_reason": "stop"}]}).encode()
                status, job, _ = self.request("/api/workflow/jobs", "POST", payload, cookie)
                self.assertEqual(status, 202)
                try:
                    result = self.wait_job(job["id"], cookie)
                except http.client.RemoteDisconnected:
                    self.fail("无效模型编码必须成为可读取的失败任务，不能中断轮询响应。")
                self.assertEqual(result["status"], "failed")
                self.assertNotIn("text", result)
                self.assertNotIn("PRIVATE_OUTPUT_SENTINEL", result["error"])
                self.assertTrue(result["error"])

    def test_thread_start_failure_returns_503_and_releases_unstarted_job(self):
        cookie = self.login()
        service = self.api.workflow_service
        service.config = dataclasses.replace(self.config, daily_limit=1)
        # 只替换后端的线程依赖；本地 HTTP 服务器仍使用真实线程。
        with mock.patch("workflow_backend.threading") as worker_threads:
            worker_threads.Thread.return_value.start.side_effect = RuntimeError("PRIVATE_THREAD_FAILURE")
            try:
                status, body, _ = self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie)
            except http.client.RemoteDisconnected:
                self.fail("线程启动失败必须返回明确的 503，不能中断请求。")
        self.assertEqual(status, 503)
        self.assertNotIn("PRIVATE_THREAD_FAILURE", body["error"])
        self.assertEqual(service.jobs, {})
        self.assertEqual(service.daily_count, 0)
        self.assertEqual(self.provider.requests, [])
        status, job, _ = self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie)
        self.assertEqual(status, 202)
        self.assertEqual(self.wait_job(job["id"], cookie)["status"], "completed")
        self.assertEqual(service.daily_count, 1)

    def test_provider_timeout_is_bounded(self):
        self.api.workflow_service.config = dataclasses.replace(self.config, timeout_seconds=0.15)
        self.provider.release = threading.Event()
        cookie = self.login()
        start = time.monotonic()
        job = self.request("/api/workflow/jobs", "POST", self.job_payload(), cookie)[1]
        result = self.wait_job(job["id"], cookie)
        self.assertEqual(result["status"], "failed")
        self.assertLess(time.monotonic() - start, 1.5)

    def test_auth_brute_force_is_limited(self):
        for _ in range(8):
            self.assertEqual(self.request("/api/workflow/auth", "POST", {"code": "wrong"})[0], 401)
        self.assertEqual(self.request("/api/workflow/auth", "POST", {"code": self.config.access_code})[0], 429)

    def test_dispatch_does_not_require_mixin_inheritance(self):
        class PlainHandler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass
            def do_GET(self):
                if not dispatch(self):
                    self.send_error(404)
            def do_POST(self):
                if not dispatch(self):
                    self.send_error(404)
        self.api.RequestHandlerClass = PlainHandler
        cookie = self.login()
        self.assertTrue(self.request("/api/workflow/status", cookie=cookie)[1]["authenticated"])


class ParserTests(unittest.TestCase):
    def test_failed_upstream_error_is_distinct_from_output_limit_and_redacted(self):
        terminal = {"type": "response.failed", "response": {"status": "failed", "error": {"code": "upstream_error", "message": "PRIVATE_SOURCE synthetic-provider-key"},
                    "usage": {"input_tokens": 8000, "output_tokens": 12, "total_tokens": 8012, "output_tokens_details": {"reasoning_tokens": 10, "text": "PRIVATE_SOURCE"}}}}
        diagnostics = []
        with self.assertRaises(ProviderError) as caught:
            parse_provider_response(("data: " + json.dumps(terminal) + "\n\n").encode(), "text/event-stream", "codex_responses", diagnostic_sink=diagnostics.append)
        self.assertEqual(caught.exception.code, "upstream_error")
        self.assertIn("上游", str(caught.exception))
        self.assertNotIn("缩小", str(caught.exception))
        self.assertEqual(diagnostics[0]["event_type"], "response.failed")
        self.assertEqual(diagnostics[0]["error_code"], "upstream_error")
        self.assertEqual(diagnostics[0]["usage"]["reasoning_tokens"], 10)
        self.assertNotIn("PRIVATE_SOURCE", json.dumps(diagnostics))
        self.assertNotIn("synthetic-provider-key", json.dumps(diagnostics))

    def test_max_output_tokens_incomplete_reports_exact_safe_reason(self):
        response = {"status": "incomplete", "incomplete_details": {"reason": "max_output_tokens"},
                    "usage": {"input_tokens": 9000, "output_tokens": 12000, "total_tokens": 21000, "output_tokens_details": {"reasoning_tokens": 11900}}, "output": []}
        for body, content_type in [(json.dumps(response).encode(), "application/json"),
                                    (("data: " + json.dumps({"type": "response.incomplete", "response": response}) + "\n\n").encode(), "text/event-stream")]:
            diagnostics = []
            with self.assertRaises(ProviderError) as caught:
                parse_provider_response(body, content_type, "codex_responses", diagnostic_sink=diagnostics.append)
            self.assertEqual(caught.exception.code, "output_limit")
            self.assertIn("输出上限", str(caught.exception))
            self.assertEqual(diagnostics[0]["incomplete_reason"], "max_output_tokens")
            self.assertEqual(diagnostics[0]["usage"]["output_tokens"], 12000)

    def test_unknown_terminal_codes_cannot_smuggle_secret_values_to_logs(self):
        response = {"status": "incomplete", "incomplete_details": {"reason": "PRIVATE_SOURCE"},
                    "error": {"code": "synthetic-provider-key", "message": "PRIVATE_SOURCE"},
                    "usage": {"input_tokens": "PRIVATE_SOURCE", "output_tokens": True, "total_tokens": -1}}
        diagnostics = []
        with self.assertRaises(ProviderError) as caught:
            parse_provider_response(json.dumps(response).encode(), "application/json", "codex_responses", diagnostic_sink=diagnostics.append)
        self.assertEqual(caught.exception.code, "incomplete_unknown")
        self.assertEqual(diagnostics[0]["usage"], {})
        self.assertNotIn("PRIVATE_SOURCE", json.dumps(diagnostics))
        self.assertNotIn("synthetic-provider-key", json.dumps(diagnostics))

    def test_top_level_error_event_keeps_only_safe_error_code(self):
        diagnostics = []
        body = b'data: {"type":"error","code":"upstream_error","message":"PRIVATE_SOURCE"}\n\n'
        with self.assertRaises(ProviderError) as caught:
            parse_provider_response(body, "text/event-stream", "codex_responses", diagnostic_sink=diagnostics.append)
        self.assertEqual(caught.exception.code, "upstream_error")
        self.assertEqual(diagnostics[0]["error_code"], "upstream_error")
        self.assertNotIn("PRIVATE_SOURCE", json.dumps(diagnostics))

    def test_quality_cannot_pass_with_high_risk_or_missing_material(self):
        payload = {"summary": "合成审阅", "scope": "提供的剧本", "coverage": ["已检查项目"], "incomplete": False, "verdict": "pass",
                   "issues": [{"id": "Q1", "severity": "P1", "category": "高风险", "location": "第一集", "quote": "原文", "problem": "具体问题", "suggestion": "修复建议"}]}
        self.assertEqual(json.loads(canonical_result("quality", json.dumps(payload)))["verdict"], "revise")
        payload["incomplete"] = True
        self.assertEqual(json.loads(canonical_result("quality", json.dumps(payload)))["verdict"], "insufficient")
        del payload["coverage"]
        with self.assertRaises(ProviderError):
            canonical_result("quality", json.dumps(payload))

    def test_responses_sse_and_json_keep_complete_text_once(self):
        self.assertEqual(parse_provider_response(completed_sse("完整中文正文"), "text/event-stream", "codex_responses"), "完整中文正文")
        payload = {"status": "completed", "output": [{"type": "message", "content": [{"type": "output_text", "text": "正文"}]}]}
        self.assertEqual(parse_provider_response(json.dumps(payload).encode(), "application/json", "codex_responses"), "正文")

    def test_chat_sse_and_json(self):
        payload = {"choices": [{"message": {"content": "聊天正文"}, "finish_reason": "stop"}]}
        self.assertEqual(parse_provider_response(json.dumps(payload).encode(), "application/json", "chat_completions"), "聊天正文")
        events = [{"choices": [{"delta": {"content": "聊天"}, "finish_reason": None}]}, {"choices": [{"delta": {"content": "正文"}, "finish_reason": "stop"}]}]
        body = "".join("data: " + json.dumps(event) + "\n\n" for event in events) + "data: [DONE]\n\n"
        self.assertEqual(parse_provider_response(body.encode(), "text/event-stream", "chat_completions"), "聊天正文")

    def test_partial_failed_or_empty_results_cannot_claim_completion(self):
        values = [
            b'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
            b'data: {"type":"response.failed","response":{"error":{"message":"PRIVATE"}}}\n\n',
            b'{"status":"incomplete","output":[]}',
            b'{"status":"completed","output":[]}',
        ]
        for body in values:
            with self.assertRaises(ProviderError):
                parse_provider_response(body, "text/event-stream" if body.startswith(b"data:") else "application/json", "codex_responses")


if __name__ == "__main__":
    unittest.main()
