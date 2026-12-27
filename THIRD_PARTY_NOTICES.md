# 第三者ライセンス

mycmux は GPL-3.0 で配布しています (`LICENSE`)。この一覧は、mycmux に含まれる第三者のコードと、その使用許諾です。同梱フォントの使用許諾は、設定の「アプリ情報」の「同梱フォントのライセンス」にあります。

## T3 Code (MIT License)

- 出どころ: https://github.com/pingdotgg/t3code (commit 8a7035ff)
- 写したファイルと、Rust へ書き移したファイル (各ファイルの頭にも出どころと使用許諾を書いています):
- `src/lib/trialVisibleAnimation.ts` ← `apps/web/src/lib/visibleAnimation.ts`
- `src/lib/trialObserveResize.ts` ← `apps/web/src/lib/observeResize.ts`
- `src/components/terminal/TrialAnimatedHeight.tsx` ← `apps/web/src/components/AnimatedHeight.tsx`
- `src/components/terminal/TrialConversation.css` ← `apps/web/src/index.css` の 552–578 行 (動いている道具の光沢) と 2250–2265 行 (出てくる Markdown のブロックの fade) を、このファイルの規則へ書き移した (高さの動きは `apps/web/src/components/AnimatedHeight.tsx` の値)。ファイルの頭に、一部を写したことを書いています。会話の幅・発言・Markdown の値は、T3 Code を読んで mycmux の色と大きさの決まりで書き直したもので、コードは写していません
- `src-tauri/src/agent_wire/streaming.rs` ← `apps/server/src/orchestration-v2/assistantStreaming.ts` と `apps/server/src/orchestration-v2/Adapters/ProviderTextDeltaCoalescer.ts` (Rust へ書き移した)。その試験 (`apps/server/src/orchestration-v2/assistantStreaming.test.ts` の入力例と期待) も、同じファイルの試験へ書き移した
- T3 Code を読んで作り直した部分 (コードは写していません): 会話の作業の記録の畳み (`src/lib/trialWorkLog.ts`)、会話の行ごとの描き直し (`src/components/dashboard/TrialTranscript.tsx`)、Markdown のブロックの使い回し (`src/components/dashboard/TrialMarkdown.tsx`)、会話の画面の配置と Markdown の体裁の値 (`src/components/terminal/TrialConversation.css`)、承認と質問のパネル (`src/components/terminal/TrialConversation.tsx`)

```text
MIT License

Copyright (c) 2026 T3 Tools Inc.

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

## OpenAI Codex の app-server の schema (Apache License 2.0)

- 出どころ: https://github.com/openai/codex (app-server 0.171.0 と 0.177.4 が出力する JSON Schema)
- 使った場所: `src-tauri/src/agent_wire/codex_schema.rs` (schema の項目名に合わせた型)、`src-tauri/src/agent_wire/codex_schema/approval.rs` (0.177.4 の許可依頼とファイル変更の検査)
- OpenAI Codex の NOTICE のうち、この部分に関わる表示:

```text
OpenAI Codex
Copyright 2025 OpenAI
```

```text
                              Apache License
                        Version 2.0, January 2004
                     http://www.apache.org/licenses/

TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION

1. Definitions.

   "License" shall mean the terms and conditions for use, reproduction,
   and distribution as defined by Sections 1 through 9 of this document.

   "Licensor" shall mean the copyright owner or entity authorized by
   the copyright owner that is granting the License.

   "Legal Entity" shall mean the union of the acting entity and all
   other entities that control, are controlled by, or are under common
   control with that entity. For the purposes of this definition,
   "control" means (i) the power, direct or indirect, to cause the
   direction or management of such entity, whether by contract or
   otherwise, or (ii) ownership of fifty percent (50%) or more of the
   outstanding shares, or (iii) beneficial ownership of such entity.

   "You" (or "Your") shall mean an individual or Legal Entity
   exercising permissions granted by this License.

   "Source" form shall mean the preferred form for making modifications,
   including but not limited to software source code, documentation
   source, and configuration files.

   "Object" form shall mean any form resulting from mechanical
   transformation or translation of a Source form, including but
   not limited to compiled object code, generated documentation,
   and conversions to other media types.

   "Work" shall mean the work of authorship, whether in Source or
   Object form, made available under the License, as indicated by a
   copyright notice that is included in or attached to the work
   (an example is provided in the Appendix below).

   "Derivative Works" shall mean any work, whether in Source or Object
   form, that is based on (or derived from) the Work and for which the
   editorial revisions, annotations, elaborations, or other modifications
   represent, as a whole, an original work of authorship. For the purposes
   of this License, Derivative Works shall not include works that remain
   separable from, or merely link (or bind by name) to the interfaces of,
   the Work and Derivative Works thereof.

   "Contribution" shall mean any work of authorship, including
   the original version of the Work and any modifications or additions
   to that Work or Derivative Works thereof, that is intentionally
   submitted to Licensor for inclusion in the Work by the copyright owner
   or by an individual or Legal Entity authorized to submit on behalf of
   the copyright owner. For the purposes of this definition, "submitted"
   means any form of electronic, verbal, or written communication sent
   to the Licensor or its representatives, including but not limited to
   communication on electronic mailing lists, source code control systems,
   and issue tracking systems that are managed by, or on behalf of, the
   Licensor for the purpose of discussing and improving the Work, but
   excluding communication that is conspicuously marked or otherwise
   designated in writing by the copyright owner as "Not a Contribution."

   "Contributor" shall mean Licensor and any individual or Legal Entity
   on behalf of whom a Contribution has been received by Licensor and
   subsequently incorporated within the Work.

2. Grant of Copyright License. Subject to the terms and conditions of
   this License, each Contributor hereby grants to You a perpetual,
   worldwide, non-exclusive, no-charge, royalty-free, irrevocable
   copyright license to reproduce, prepare Derivative Works of,
   publicly display, publicly perform, sublicense, and distribute the
   Work and such Derivative Works in Source or Object form.

3. Grant of Patent License. Subject to the terms and conditions of
   this License, each Contributor hereby grants to You a perpetual,
   worldwide, non-exclusive, no-charge, royalty-free, irrevocable
   (except as stated in this section) patent license to make, have made,
   use, offer to sell, sell, import, and otherwise transfer the Work,
   where such license applies only to those patent claims licensable
   by such Contributor that are necessarily infringed by their
   Contribution(s) alone or by combination of their Contribution(s)
   with the Work to which such Contribution(s) was submitted. If You
   institute patent litigation against any entity (including a
   cross-claim or counterclaim in a lawsuit) alleging that the Work
   or a Contribution incorporated within the Work constitutes direct
   or contributory patent infringement, then any patent licenses
   granted to You under this License for that Work shall terminate
   as of the date such litigation is filed.

4. Redistribution. You may reproduce and distribute copies of the
   Work or Derivative Works thereof in any medium, with or without
   modifications, and in Source or Object form, provided that You
   meet the following conditions:

   (a) You must give any other recipients of the Work or
       Derivative Works a copy of this License; and

   (b) You must cause any modified files to carry prominent notices
       stating that You changed the files; and

   (c) You must retain, in the Source form of any Derivative Works
       that You distribute, all copyright, patent, trademark, and
       attribution notices from the Source form of the Work,
       excluding those notices that do not pertain to any part of
       the Derivative Works; and

   (d) If the Work includes a "NOTICE" text file as part of its
       distribution, then any Derivative Works that You distribute must
       include a readable copy of the attribution notices contained
       within such NOTICE file, excluding those notices that do not
       pertain to any part of the Derivative Works, in at least one
       of the following places: within a NOTICE text file distributed
       as part of the Derivative Works; within the Source form or
       documentation, if provided along with the Derivative Works; or,
       within a display generated by the Derivative Works, if and
       wherever such third-party notices normally appear. The contents
       of the NOTICE file are for informational purposes only and
       do not modify the License. You may add Your own attribution
       notices within Derivative Works that You distribute, alongside
       or as an addendum to the NOTICE text from the Work, provided
       that such additional attribution notices cannot be construed
       as modifying the License.

   You may add Your own copyright statement to Your modifications and
   may provide additional or different license terms and conditions
   for use, reproduction, or distribution of Your modifications, or
   for any such Derivative Works as a whole, provided Your use,
   reproduction, and distribution of the Work otherwise complies with
   the conditions stated in this License.

5. Submission of Contributions. Unless You explicitly state otherwise,
   any Contribution intentionally submitted for inclusion in the Work
   by You to the Licensor shall be under the terms and conditions of
   this License, without any additional terms or conditions.
   Notwithstanding the above, nothing herein shall supersede or modify
   the terms of any separate license agreement you may have executed
   with Licensor regarding such Contributions.

6. Trademarks. This License does not grant permission to use the trade
   names, trademarks, service marks, or product names of the Licensor,
   except as required for reasonable and customary use in describing the
   origin of the Work and reproducing the content of the NOTICE file.

7. Disclaimer of Warranty. Unless required by applicable law or
   agreed to in writing, Licensor provides the Work (and each
   Contributor provides its Contributions) on an "AS IS" BASIS,
   WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or
   implied, including, without limitation, any warranties or conditions
   of TITLE, NON-INFRINGEMENT, MERCHANTABILITY, or FITNESS FOR A
   PARTICULAR PURPOSE. You are solely responsible for determining the
   appropriateness of using or redistributing the Work and assume any
   risks associated with Your exercise of permissions under this License.

8. Limitation of Liability. In no event and under no legal theory,
   whether in tort (including negligence), contract, or otherwise,
   unless required by applicable law (such as deliberate and grossly
   negligent acts) or agreed to in writing, shall any Contributor be
   liable to You for damages, including any direct, indirect, special,
   incidental, or consequential damages of any character arising as a
   result of this License or out of the use or inability to use the
   Work (including but not limited to damages for loss of goodwill,
   work stoppage, computer failure or malfunction, or any and all
   other commercial damages or losses), even if such Contributor
   has been advised of the possibility of such damages.

9. Accepting Warranty or Additional Liability. While redistributing
   the Work or Derivative Works thereof, You may choose to offer,
   and charge a fee for, acceptance of support, warranty, indemnity,
   or other liability obligations and/or rights consistent with this
   License. However, in accepting such obligations, You may act only
   on Your own behalf and on Your sole responsibility, not on behalf
   of any other Contributor, and only if You agree to indemnify,
   defend, and hold each Contributor harmless for any liability
   incurred by, or claims asserted against, such Contributor by reason
   of your accepting any such warranty or additional liability.

END OF TERMS AND CONDITIONS
```

## Agent Client Protocol の schema (Apache License 2.0)

- 出どころ: https://github.com/agentclientprotocol/agent-client-protocol (schema の method と項目の名前)
- 使った場所: `src-tauri/src/agent_wire/acp_port.rs` (Gemini と Grok に送る物と受け取る物を、schema の method と項目の名前に合わせて書いた。schema のファイルや型の定義は写していません)
- 著作権の表示 (原本に NOTICE のファイルはありません):

```text
Copyright 2025 Zed Industries, Inc. and contributors
```

- 使用許諾の全文は、上の「OpenAI Codex の app-server の schema」の節にある Apache License 2.0 と同じです。

## Tauri (Apache License 2.0)

- 出どころ: https://github.com/tauri-apps/tauri (2.11.6 の `crates/tauri/src/protocol/asset.rs`)
- 元にして書き直したコード: `src-tauri/src/commands/artifact/asset.rs` (資料のタブにファイルの中身を渡す所。範囲を指定した読み取りの答え方)
- 著作権の表示:

```text
Copyright 2019-2024 Tauri Programme within The Commons Conservancy
```

- 使用許諾の全文は、上の「OpenAI Codex の app-server の schema」の節にある Apache License 2.0 と同じです。

## tao (Apache License 2.0)

- 出どころ: https://github.com/tauri-apps/tao (0.35.3)
- 同梱しているコード: `src-tauri/vendor/tao-0.35.3` (Windows で入力が止まる不具合の直しを足したもの。変えた所は `docs/tao-maintenance.md`)
- 著作権の表示:

```text
Copyright 2014-2021 The winit contributors
Copyright 2021-2023 Tauri Programme within The Commons Conservancy
```

- 使用許諾の全文は、上の「OpenAI Codex の app-server の schema」の節にある Apache License 2.0 と同じです。

## portable-pty (MIT License)

- 出どころ: https://github.com/wez/wezterm (portable-pty 0.8.1)
- 同梱しているコード: `src-tauri/vendor/portable-pty-0.8.1` (理由は `docs/portable-pty-maintenance.md`)

```text
MIT License

Copyright (c) 2018 Wez Furlong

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

## Python (PSF License Agreement)

- 出どころ: https://www.python.org/ (3.14.11)。macOS の版は https://github.com/astral-sh/python-build-standalone のビルドです
- 使っている場所: ポケット (スマホ用のサーバー) を動かすために同梱しています。Windows の版はそのままで、macOS の版は、使わない部品 (IDLE・Tk・pip など) を外しています
- 著作権の表示と使用許諾の全文は、同梱している Python のフォルダにあります
  - Windows の版: `LICENSE.txt` (python.org が配布に付けている物で、部品の分も載っています)
  - macOS の版: Python の分は `lib/python3.14/LICENSE.txt`、中に入っている部品 (OpenSSL など) の分は `LICENSE.parts.txt`

## ポケット (スマホ用のサーバー・MIT License)

- 出どころ: https://github.com/miyafcos/pocket-mycmux-oss (使う版は `scripts/fetch_pocket_bundle.py` で固定)
- 著作権の表示と使用許諾の全文は、同梱している `pocket/server/LICENSE` にあります
- 中の `scripts/mycmux_agent_cli_v088.py` は mycmux のコマンドで、GPL-3.0 です (`pocket/server/THIRD_PARTY_NOTICES.md`)

## lobe-icons (MIT License)

- 出どころ: https://github.com/lobehub/lobe-icons
- 使った場所: `src/components/icons/AgentIcons.tsx` の OpenAI (ChatGPT・ChatGPT dots)・NotebookLM・Claude のアイコン (SVG の path を写した)。それぞれの標識は、各社の商標です

```text
MIT License

Copyright (c) 2023 LobeHub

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
