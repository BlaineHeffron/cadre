---
description: REA guide for Android APK declarations, classes, methods, and static references.
---

<!--
Copyright (c) 2026 morluto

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
-->

# Android application artifacts

Start with `inspect_android_package` on the caller's APK path for package
identity, manifest declarations, coverage, and inline Evidence. Use
`search_android_classes` to find candidates, `inspect_android_class` for one
class's members, `inspect_android_method` for decompilation, and
`trace_android_references` for incoming static references. Each call takes its
own APK path and explicit selectors; do not open a native session first.
Choose an `overload_index` from the class inventory when methods are ambiguous
instead of guessing. `search_android_classes` returns 256 matches by default;
follow a non-null `next_offset` with the same query and stop at `null`.

For package, class, method, and reference inspection, omitting `detail` can
return a summary when the full result exceeds the agent result budget. Request
`detail: "complete"` for everything inline, or `detail: "summary"` to retain the
complete Evidence and page `normalized_result.parent_evidence_id` with
`inspect_analysis_view`:

| Evidence | View `kind` | `facet` |
| --- | --- | --- |
| Package | `android` | `components` for rows the summary only counts, `manifest` for manifest text |
| Class | `android-class` | `methods`, `fields`, `inner-classes`, or `mapping-symbols` when a mapping was supplied |
| References | `android-references` | `references` |

On the CLI, an explicit summary requires `--evidence_output`, which writes a
bundle; `--view` selects the page:

```sh
rea inspect-android-package APK --detail summary --evidence_output PATH --view '{"kind":"android","facet":"components"}'
```

For JNI implementations, use `inspect_android_jni_bindings` with raw DEX
class/method identities and optional descriptors, ABI, or library paths. Prefer
`detail: "summary"` and page `android-jni` views. It reads DEX/ELF bytes without
the decompiler or execution: matched means an observed candidate, ambiguity
survives class selection, partial scans do not establish uniqueness or absence,
and runtime registration and loading remain unknown.

For an R8/ProGuard build with its `mapping.txt`, pass the absolute
`mapping_path` to `inspect_android_class` or `inspect_android_method`, preferring
`detail: "summary"`; request complete detail when you need the full inline
response. Keep selecting by observed names; the `mapping` block
reports each symbol as `mapped`, `ambiguous`, or `unmapped`. REA does not verify
that the mapping belongs to the APK build.

The provider requires a separately supplied headless JADX MCP JAR 0.8.0 and
a full JDK 17 or newer, including `jdk.compiler`. `REA_JADX_MCP_JAR` selects the
absolute JAR path; `JAVA_HOME` can select Java. Nothing installs them; report a
missing prerequisite for the Android task specifically.

Calls use one worker and provider deadlines (`REA_JADX_OPERATION_TIMEOUT_MS`,
default 120000). On a running server, set `jadx.operation_timeout_ms` through
`update_analysis_settings` and retry once work and cleanup settle. The APK is
never launched, and no emulator is required.

Manifest entries and decompiled text are static observations, not execution or
policy enforcement. Incoming references are recovered static relationships;
reflection, dynamic loading, and unresolved calls remain unknown. Preserve
artifact digests, locations, diagnostics, and incomplete coverage. For archive
members rather than code analysis, use `open_binary` and `inspect_artifact`.

<!-- upstream: morluto/rea@b945c9c .agents/skills/reverse-engineer-anything/references/android-applications.md -->
