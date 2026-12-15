# Offline E5 worker for the Windows Host

The Host loads one private Windows x64 CPU runtime from `runtime/rag`. The worker reads UTF-8 JSON Lines from standard input. It uses a local tokenizer and model and does not download weights, connect to an embedding service or write a vector database. The calling Host selects the texts and owns their access control and caching.

## Build

From the full Client checkout or the Host source archive, use a Windows x64 Python 3.12 interpreter. The first command needs HTTPS access to the public sources listed in `packaging/prepare_rag.py`. It writes a private download cache and a new output directory. It does not install packages into the build interpreter. Existing output directories are refused.

```powershell
python -B packaging/prepare_rag.py --output ../runtime/rag --cache ../build-embed/cache
if ($LASTEXITCODE -ne 0) { throw 'E5 preparation failed' }
$env:SCAPI_TEST_HOST_ROOT = (Resolve-Path -LiteralPath 'host').Path
$env:SCAPI_RAG_RUNTIME = (Resolve-Path -LiteralPath '../runtime/rag').Path
python -B host/tests/test_rag_embed.py -v
```

For an offline rebuild, copy the complete cache to the build machine and run the following command with an unused destination.

```powershell
python -B packaging/prepare_rag.py --offline --output ../build-embed/rebuilt/rag --cache ../build-embed/cache
```

The script checks the SHA-256 of each source, expands the archives into a temporary directory, then starts the worker and requests an embedding before moving the result into place. A corrupt or missing offline cache entry fails the build. The published directory includes `sources.json` with original URLs and checksums. Include the complete runtime directory in the Host bundle at `_internal/runtime/rag`. Keep the download cache outside the bundle.

To run the tests against a selected bundle, set `SCAPI_TEST_HOST_ROOT` to its `_internal/host` directory and `SCAPI_RAG_RUNTIME` to its `_internal/runtime/rag` directory.

## Worker contract

```powershell
../runtime/rag/python.exe -B -u host/rag_embed.py --assets ../runtime/rag
```

Wait for `{"ready":true}`. Write one request per line, for example `{"id":"a1","texts":["How do I repair a building?"],"kind":"query"}`. The reply contains the same string ID and a `vectors` array in request order. Each vector consists of 384 finite, L2-normalized values. Use `passage` for stored texts. An empty batch returns an empty array. A rejected request returns `id` and an error code, with a null ID for an unparseable request. A load failure returns `{"id":null,"error":"load_failed"}` and exits with code 1. Closing stdin ends the worker after pending lines have been processed.

Each text is tokenized with the E5 query or passage prefix. Texts beyond the model’s 512-token window are processed in consecutive blocks, reserving room for the prefix and both special tokens in every block. The encoder computes the mean over all attended tokens in each unpadded block, weights these means by payload length and normalizes the combined vector. Every block contributes. A short fact in a long passage can still have little effect on the combined vector. Batch items are encoded serially to avoid padding and input-dependent quantization between texts. ONNX Runtime uses at most two intra-op threads with idle spinning disabled. Memory for input text, token IDs and returned vectors still grows with request size.

For normal Host use the notebook worker supplies `--owned --center`. Closing the dedicated input pipe ends a running helper, including during inference. The encoder subtracts a Chinese or English reference mean for each prefix and normalizes again. These reference sentences are independent of the notebooks. The worker embeds long notes as passages, plus the tags and any custom applicability conditions. It keeps the offset of the best matching passage for a short excerpt. Retrieve full context and revisions with `get`. A semantic score indicates a possible text match and never verifies an observation.

## Sources and notices

* [Multilingual E5 Small](https://huggingface.co/intfloat/multilingual-e5-small) declares MIT licensing. The bundle includes its model card and the [UniLM project license](https://github.com/microsoft/unilm/blob/master/LICENSE) as `E5-LICENSE.txt`.
* The [Xenova ONNX export](https://huggingface.co/Xenova/multilingual-e5-small/tree/761b726dd34fb83930e26aab4e9ac3899aa1fa78) supplies `onnx/model_int8.onnx` (stored as `model.onnx`), `tokenizer.json`, `config.json` and `Xenova.md`.
* Python 3.12.10 uses the Windows embeddable distribution and retains `LICENSE.txt`. Tokenizers 0.22.1 retains `tokenizers-LICENSE.txt`. ONNX Runtime 1.23.2 retains `onnxruntime/LICENSE` and `onnxruntime/ThirdPartyNotices.txt`. NumPy 2.3.5 and packaging 25.0 include licenses in their distribution metadata. Only the local CPU inference path is supported.
* The MSVC runtime DLLs come from the Windows x64 `msvc-runtime` 14.44.35112 wheel. Its redistribution notice is in `MSVC-LICENSE.txt`. Review the applicable Microsoft redistribution terms before external distribution.
