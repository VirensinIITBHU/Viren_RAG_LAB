"""
download_models.py

Fetches the embedding and reranker models at image build time, pinned to exact
revisions, so containers start without network access to Hugging Face.
Only the safetensors weights are fetched (the repos also hold ONNX and .bin copies).
"""

import os

from huggingface_hub import snapshot_download

MODELS = {
    "BAAI/bge-small-en-v1.5": "5c38ec7c405ec4b44b94cc5a9bb96e735b38267a",
    "BAAI/bge-reranker-base": "2cfc18c9415c912f9d8155881c133215df768a70",
}

if __name__ == "__main__":
    for repo, revision in MODELS.items():
        path = snapshot_download(repo, revision=revision, ignore_patterns=["*.bin", "onnx/*", "*.md"])
        # The app loads models by name; point the "main" ref at the pinned
        # revision so that works with HF_HUB_OFFLINE=1.
        refs = path.rsplit("/snapshots/", 1)[0] + "/refs"
        os.makedirs(refs, exist_ok=True)
        with open(f"{refs}/main", "w") as f:
            f.write(revision)
        print(f"{repo}@{revision[:8]} -> {path}")
