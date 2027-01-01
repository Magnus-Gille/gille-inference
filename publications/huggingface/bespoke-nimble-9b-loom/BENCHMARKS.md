# Benchmarks

Measured 2026-12-28 on one Ryzen AI Max+ 395 (Strix Halo, gfx1151) with 128 GB of memory, Linux. One request at a time, with all weights on the GPU and the other models on the machine unloaded.

## Time per request

Median milliseconds. The number of runs is in parentheses. A value with (1) is a single run.

| Tokens per question | Questions | PyTorch, bf16 | llama.cpp, Q8_0 | Loom, Q8_0 |
|---:|---:|---:|---:|---:|
| 462 | 1 | 506 (20) | 411 (20) | 292 (20) |
| 482 | 3 | 1,522 (10) | 525 (20) | 313 (20) |
| 490 | 4 | 2,025 (8) | 517 (20) | 426 (20) |
| 694 | 8 | 5,501 (3) | 1,325 (12) | 577 (20) |
| 1,293 | 16 | 22,012 (1) | 4,698 (4) | 902 (17) |
| 1,930 | 1 | 2,141 (8) | 1,542 (10) | 1,140 (14) |
| 1,905 | 3 | 6,180 (3) | 1,641 (10) | 1,152 (14) |
| 1,896 | 4 | 8,191 (3) | 1,634 (10) | 1,155 (13) |
| 1,879 | 8 | 16,451 (1) | 3,252 (5) | 1,174 (13) |
| 1,934 | 16 | 34,201 (1) | 6,794 (3) | 1,299 (12) |
| 7,577 | 1 | 9,336 (3) | 6,037 (3) | 4,392 (4) |
| 7,605 | 3 | 28,975 (1) | 6,233 (3) | 4,445 (4) |
| 7,604 | 4 | 38,110 (1) | 6,202 (3) | 4,466 (4) |
| 7,573 | 8 | 75,007 (1) | 12,360 (3) | 4,528 (4) |
| 7,486 | 16 | 187,625 (1) | 24,613 (1) | 4,692 (4) |

"Tokens per question" is the whole prompt of one question: the instructions, the text and all the questions in the request. Most of it is the same for every question.

## Start and memory

| | PyTorch | llama.cpp | Loom |
|---|---:|---:|---:|
| Load time, seconds | 15.2 | 6.0 | 3.8 |
| First request after that, ms | 8,663 | 566 | 384 |
| Peak GPU memory, MiB | 22,536 | 11,047 | 10,711 |
| Peak use of system memory, MiB | 32,163 | 11,686 | 11,555 |

The load times cannot be compared directly. The Q8_0 file had just been read and was in the disk cache. The PyTorch weights may have come from disk. CPU and GPU share memory on this machine, so the last two rows overlap.

## Same answers as PyTorch

210 questions about 70 short, invented texts in Swedish: 70 yes/no, 70 choices and 70 scores, three per request.

| | llama.cpp | Loom |
|---|---:|---:|
| Same top answer as PyTorch | 210 of 210 | 210 of 210 |
| Median difference in probability | 0.0016 | 0.0012 |
| Largest difference in probability | 0.095 | 0.152 |

The questions and their answer key were written by an AI model, and no human has checked the key. We therefore publish how well the engines agree, and no accuracy figure.

## Settings

- **PyTorch:** the reference code in `bespokelabs/Bespoke-Nimble-9B` at `bd792f44`, on ROCm. It answers one question at a time and reads the text again for each. `causal_conv1d` and `flash-linear-attention` were not installed, so these are not the best numbers PyTorch can reach.
- **llama.cpp:** v1.2.0 (`7b923e60`), Vulkan, all layers on the GPU, flash attention, four slots, `-b 2048 -ub 2048`. It read the shared text once for up to four questions. Other settings and the ROCm backend were not tried.
- **Loom:** hrx-loom 0.3.0 and the package in this repository. It reads the shared text once for all questions.
- llama.cpp and Loom used the same Q8_0 file, SHA256 `581570422601c2b1d7e4ca215bde8b24c9b6925307f6cf08c616e1999b1ae17a`. All three had a small HTTP server in front, and the times include it.
- All input was made up for the test.

## The server in this repository

The tables above were measured with an earlier version of the server. On 2027-01-01 that version and `nimble_server.py` were compared on the same machine and with the same requests, up to 8 runs per case:

| | Earlier version | `nimble_server.py` |
|---|---:|---:|
| Sum of the medians of the 15 cases, ms | 29,129 | 29,344 |
| Load time, seconds | 3.2 | 3.4 |
| Peak GPU memory, MiB | 10,775 | 10,711 |

All 210 answers were the same, with no difference in probability. Both were 3 to 7 % faster than in the first table; we do not know why.
