"""Real worker/store/HTTP smoke for the model harness without model weights."""
import gzip
import hashlib
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import unittest

ROOT = Path(__file__).resolve().parents[2]


def vector(index, text):
    # Distinguish documents even when both chunks have the same ordinal.
    return [index + 1, int.from_bytes(hashlib.sha256(text.encode()).digest()[:2], 'big') + 1]


class WorkerIdleProbeTests(unittest.TestCase):
    def assert_round(self, documents, calls, completions, batch):
        # Jobs created in one millisecond are leased in ID order. The store
        # records ingestion order, so match by the actual completion's chunk IDs.
        self.assertEqual(len(documents), 2)
        pending = {tuple(c['id'] for c in doc['chunks']): doc['chunks'] for doc in documents}
        self.assertEqual(len(pending), 2)
        self.assertEqual(len({tuple(vector(i, c['content'])) for chunks in pending.values()
                              for i, c in enumerate(chunks)}), 2 * batch)
        for call, completion in zip(calls, completions, strict=True):
            embeddings = completion['body']['embeddings']
            ids = tuple(entry['chunkId'] for entry in embeddings)
            self.assertIn(ids, pending)
            chunks = pending.pop(ids)
            self.assertEqual(len(chunks), batch)
            self.assertEqual(call['vectors'], [vector(i, c['content']) for i, c in enumerate(chunks)])
            self.assertEqual(call['inputs'], [c['content'] for c in chunks])
            self.assertEqual(call['vectors'], [entry['embedding'] for entry in embeddings])
            self.assertEqual(call['vectors'], [json.loads(c['embedding_json']) for c in chunks])
        self.assertFalse(pending)

    def test_reversed_lease_order_preserves_binding_and_rejects_swaps_and_duplicates(self):
        docs = [{'chunks': [{'id': name, 'content': name, 'embedding_json': json.dumps(vector(0, name))}]} for name in ('a', 'b')]
        calls = [{'inputs': [name], 'vectors': [vector(0, name)]} for name in ('b', 'a')]
        completed = [{'body': {'embeddings': [{'chunkId': name, 'embedding': vector(0, name)}]}} for name in ('b', 'a')]
        self.assert_round(docs, calls, completed, 1)
        with self.assertRaises(AssertionError):
            self.assert_round(docs, calls, completed[::-1], 1)
        with self.assertRaises(AssertionError):
            self.assert_round(docs, calls[:1] * 2, completed[:1] * 2, 1)
        docs[1]['chunks'][0]['embedding_json'] = docs[0]['chunks'][0]['embedding_json']
        with self.assertRaises(AssertionError):
            self.assert_round(docs, calls, completed, 1)

    def test_real_worker_lease_vectors_and_idle_snapshots(self):
        inputs = []
        class Endpoint(BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
                inputs.append(body['input'])
                raw = json.dumps({'data': [{'index': i, 'embedding': vector(i, text)} for i, text in enumerate(body['input'])]}).encode()
                self.send_response(200); self.send_header('Content-Length', str(len(raw)))
                self.end_headers(); self.wfile.write(raw)
        server = ThreadingHTTPServer(('127.0.0.1', 0), Endpoint)
        thread = threading.Thread(target=server.serve_forever, daemon=True); thread.start()
        try:
            for batch in (1, 32):
                for idle in (0, .8):
                    with self.subTest(batch=batch, idle=idle), tempfile.TemporaryDirectory(prefix='idle-worker-smoke-', dir=ROOT / 'docs') as folder:
                        env = {k: v for k, v in os.environ.items() if not k.startswith(('AGAT_', 'OTEL_'))}
                        env.update(AGAT_PROBE_PYTHON=sys.executable, AGAT_OTEL_ENABLED='false')
                        code = '''import { runPhase } from './scripts/benchmark-embedding-worker-idle.ts';
await runPhase({ id: 'smoke', batch: Number(process.argv[3]), idleTimeout: Number(process.argv[4]), idleSeconds: 1.2 }, process.argv[2], 'fixture', process.argv[1]);'''
                        done = subprocess.run(['node', '--import', 'tsx', '--input-type=module', '-e', code, folder,
                                               f'http://127.0.0.1:{server.server_port}/v1', str(batch), str(idle)],
                                              cwd=ROOT, env=env, text=True, capture_output=True, timeout=30)
                        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
                        report = json.loads(gzip.decompress((Path(folder) / 'smoke.worker.json.gz').read_bytes()))
                        saved = json.loads(gzip.decompress((Path(folder) / 'smoke.store.json.gz').read_bytes()))
                        self.assertEqual(len(report['calls']), 4)
                        self.assertEqual(len(report['children']), 2 if idle else 1)
                        self.assertEqual(report['activeCalls'], 0)
                        self.assertEqual(report['liveThreads'], [])
                        self.assertEqual(report['controlErrors'], [])
                        self.assertEqual(report['fdBefore'], report['fdAfter'])
                        self.assertEqual(len(report['snapshots']['afterIdle']['helperRssBytes']), 0 if idle else 1)
                        self.assertTrue(all(c['returncode'] == 0 and c['stdinClosed'] and c['stdoutClosed'] for c in report['children']))
                        self.assertEqual(inputs[-4:], [call['inputs'] for call in report['calls']])
                        self.assertEqual(len(saved['rounds']), 2)
                        self.assertEqual([c['status'] for c in report['completions']], [200] * 4)
                        for offset, documents in zip((0, 2), saved['rounds'], strict=True):
                            self.assert_round(documents, report['calls'][offset:offset + 2],
                                              report['completions'][offset:offset + 2], batch)
            self.assertEqual(len(inputs), 16)
        finally:
            server.shutdown(); server.server_close(); thread.join(2)


if __name__ == '__main__':
    unittest.main()
