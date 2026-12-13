# Third-party notices

The `gif_creator` encoder, a WebAssembly module embedded in `gif-worker.js` in
the Safari extension, is built from `wasm/gif-encoder/` and compiles in these
Rust crates (versions as `wasm/gif-encoder/Cargo.lock` pins them). Those
offered under a choice of licences that includes MIT are used here under the
MIT licence. `fdeflate` (the capture pass's inflater) and `simd-adler32`
after it in the table are there for decoding captures: they are `fdeflate`
and its dependency. Crates the encoder uses only in its tests are not
compiled into the module and are not listed: `png` and `miniz_oxide`, the
references its PNG reading is checked against, and `gif` and `weezl`, the
references its own GIF writer and LZW encoder are checked against. Where a
crate's MIT licence file carries no copyright line, the copyright holders are
its authors as its manifest names them.

| Crate | Version | Licence | Copyright |
| --- | --- | --- | --- |
| [`color_quant`](https://crates.io/crates/color_quant) | 1.1.0 | MIT | Copyright (c) 2016 PistonDevelopers |
| [`fdeflate`](https://crates.io/crates/fdeflate) | 0.3.7 | MIT (of MIT OR Apache-2.0) | The image-rs Developers |
| [`simd-adler32`](https://crates.io/crates/simd-adler32) | 0.3.10 | MIT | Copyright (c) [2021] [Marvin Countryman] |

The module also contains parts of the Rust standard library that the pinned
toolchain (`wasm/gif-encoder/rust-toolchain.toml`) builds against (`core`,
`alloc`, `std`, `panic_abort` and `compiler_builtins`) and of `dlmalloc`, the
allocator the standard library uses on this target. The standard library is
offered under Apache-2.0 OR MIT, and `dlmalloc` under MIT/Apache-2.0; both are
used here under the MIT licence. Their copyright notices, as the toolchain's
`share/doc/rust/COPYRIGHT-library.html` and the `dlmalloc` licence file give
them:

| Component | Version | Licence | Copyright |
| --- | --- | --- | --- |
| Rust standard library | 1.99.1 | MIT (of Apache-2.0 OR MIT) | The Rust Project Developers (see https://thanks.rust-lang.org) |
| [`dlmalloc`](https://crates.io/crates/dlmalloc) | 0.2.14 | MIT (of MIT/Apache-2.0) | Copyright (c) 2014 Alex Crichton |

`dlmalloc` is a port of Doug Lea's allocator, whose source he released to the
public domain.

Each of the copyright notices above is given with this licence:

```text
The MIT License (MIT)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## NeuQuant

`color_quant` contains Anthony Dekker's NeuQuant algorithm, which the encoder
uses to learn its palette. The licence of NeuQuant requires its copyright
notice to remain intact in copies, so the notice that opens `color_quant`
1.1.0's `src/lib.rs` follows exactly (`color_quant`'s own `LICENSE` file is the
MIT licence for Copyright (c) 2016 PistonDevelopers, given above):

```text
NeuQuant Neural-Net Quantization Algorithm by Anthony Dekker, 1994.
See "Kohonen neural networks for optimal colour quantization"
in "Network: Computation in Neural Systems" Vol. 5 (1994) pp 351-367.
for a discussion of the algorithm.
See also http://members.ozemail.com.au/~dekker/NEUQUANT.HTML

Incorporated bugfixes and alpha channel handling from pngnq
http://pngnq.sourceforge.net

Copyright (c) 2014 The Piston Developers

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.

NeuQuant Neural-Net Quantization Algorithm
------------------------------------------

Copyright (c) 1994 Anthony Dekker

NEUQUANT Neural-Net quantization algorithm by Anthony Dekker, 1994.
See "Kohonen neural networks for optimal colour quantization"
in "Network: Computation in Neural Systems" Vol. 5 (1994) pp 351-367.
for a discussion of the algorithm.
See also  http://members.ozemail.com.au/~dekker/NEUQUANT.HTML

Any party obtaining a copy of these files from the author, directly or
indirectly, is granted, free of charge, a full and unrestricted irrevocable,
world-wide, paid up, royalty-free, nonexclusive right and license to deal
in this software and documentation files (the "Software"), including without
limitation the rights to use, copy, modify, merge, publish, distribute, sublicense,
and/or sell copies of the Software, and to permit persons who receive
copies from any such party to do so, with the only requirement being
that this copyright notice remain intact.
```
