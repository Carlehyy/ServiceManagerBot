"""Local OpenAI-compatible embedding endpoint for the isolated WeKnora network."""
import json
from http.server import BaseHTTPRequestHandler, HTTPServer
import numpy as np
import onnxruntime as ort
from tokenizers import Tokenizer

tokenizer = Tokenizer.from_file("/model/tokenizer.json")
tokenizer.enable_truncation(max_length=512)
options = ort.SessionOptions()
options.intra_op_num_threads = 2
options.inter_op_num_threads = 1
model = ort.InferenceSession("/model/model.onnx", options, providers=["CPUExecutionProvider"])


def embed(text):
    encoded = tokenizer.encode(text)
    inputs = {"input_ids": [encoded.ids], "attention_mask": [encoded.attention_mask],
              "token_type_ids": [encoded.type_ids]}
    vector = model.run(None, {key: np.array(value, dtype=np.int64) for key, value in inputs.items()})[0][0, 0]
    return (vector / np.linalg.norm(vector)).tolist(), len(encoded.ids)


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        if self.path != "/v1/embeddings":
            return self.send_error(404)
        try:
            size = int(self.headers.get("content-length", 0))
            if not 0 < size <= 4 * 1024 * 1024:
                return self.send_error(413)
            payload = json.loads(self.rfile.read(size))
            items = payload["input"]
            if isinstance(items, str):
                items = [items]
            if not isinstance(items, list) or not 0 < len(items) <= 256 or not all(isinstance(x, str) for x in items):
                return self.send_error(400)
            data, count = [], 0
            for index, text in enumerate(items):
                vector, tokens = embed(text)
                count += tokens
                data.append(dict(object="embedding", index=index, embedding=vector))
            result = json.dumps(dict(object="list", data=data, model="bge-small-zh-v1.5",
                                     usage=dict(prompt_tokens=count, total_tokens=count))).encode()
        except (ValueError, KeyError, TypeError):
            return self.send_error(400)
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(result)))
        self.end_headers()
        self.wfile.write(result)


HTTPServer(("0.0.0.0", 8081), Handler).serve_forever()
