---
description: REA guide for native binaries, managed assemblies, archives, and extraction.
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

# Native, managed, and packaged artifacts

## Engine-free format inspectors

These take an explicit local path, need no `open_binary`, engine, or target
execution, and most accept `detail: "summary"` with retained
`inspect_analysis_view` pages. Pick the one matching the supplied file from the
connected tool list:

- Go build/module metadata `inspect_go_binary` (`include_string_literals: true`
  recovers bounded static `(ptr, len)` strings, not inlined ones); Rust cargo-auditable crates
  `inspect_rust_binary` (also WebAssembly core modules, whose `bits` may be
  null; never coerce it); project either retained parent with
  `inspect_analysis_view` kind `cyclonedx` for a CycloneDX 1.6 SBOM whose
  `compositions` stay incomplete or unknown; Unity `global-metadata.dat` `inspect_il2cpp_metadata`.
- PE: `inspect_pe_imports`, `inspect_pe_certificates` (signatures not verified),
  `inspect_pe_load_config` (TLS callbacks, CFG), `inspect_pe_resources`,
  `inspect_pe_unwind_ranges` (x64 function ranges; chained entries are
  fragments, and leaf functions have no entry), `inspect_pe_overlay` (bytes
  appended after the image; packers not identified);
  Windows `.lnk` shortcuts `inspect_windows_shortcut`.
- ELF: `inspect_elf_notes` (FDO package and dlopen fields are producer
  declarations), `inspect_elf_dependencies` (`DT_NEEDED`, SONAME, runpath,
  symbol versions; `$ORIGIN` not expanded), `inspect_elf_debug_link`
  (debuglink/build-id; optional `candidate_path` verifies one chosen file),
  `inspect_kernel_module`, `inspect_binary_layout`
  (caller-supplied pwntools), `inspect_recorded_crash` (x86-64 core),
  `inspect_elf_unwind_ranges` (function ranges that survive `strip`),
  `inspect_kernel_build_config` (kernel banner and embedded `CONFIG_*`; xz/lz4/
  zstd payloads need external decompression first).
- ELF/PE/Mach-O: `inspect_binary_hardening` (PIE, NX, RELRO, canaries;
  signature rows report presence, not validity), `inspect_native_initializers`
  (functions run before `main` or at exit; keep each entry's `resolution`),
  `inspect_dwarf_units` (compile-unit source, producer, `dwo_name`; pass the
  DWARF file inside a `.dSYM`; absent `.debug_info` describes this file only).
- Shipped `.app`, install dir, ASAR, or executable: `audit_release_exposure`
  reports what static analysis recovers; it does not establish security.
- PE/ELF exports `inspect_native_exports`; UniFFI libraries (`uniffi_*`,
  `UNIFFI_META_*` exports) `inspect_uniffi_library` (objects, constructors,
  methods, callbacks and contract checksums by name only, no argument or return
  types; a method two objects could own is counted, not confirmed); Mach-O `inspect_macho` (use summary,
  then `view: {kind: "macho", facet: "exports", ...}` on large frameworks);
  `inspect_macho_function_starts` (linker-recorded starts and data-in-code;
  universal files need `architecture`).
- Other formats: `inspect_python_pyc`, `inspect_erlang_beam`,
  `inspect_wasm_artifact`, `inspect_sqlite_database` (unavailable when REA runs on
  Node.js 22.x), `inspect_model_artifact` (GGUF/safetensors), `inspect_nuget_nupkg`, `inspect_maven_gradle_metadata`
  (versions as spelled; no interpolation or inheritance), `inspect_apk_signature`, `inspect_evm_interface`,
  `inspect_apple_ips` (`join_path` matches images to one Mach-O/dSYM by UUID),
  `inspect_desktop_application` (unknown install dirs), `inspect_deb_package`
  (maintainer scripts reported, never returned or run), `inspect_vsix_package`
  (signature presence, not validity), `inspect_oci_image_layout` (directory form
  only; `include_env_values: false` omits Env values).
- Firmware: `inspect_firmware_architecture_candidates` (CPU family, endianness
  and Cortex-M `base_address` candidates for an unknown blob; ELF `e_machine`
  without a strict majority is `mixed`), `inspect_firmware_vector_table` (ARM
  M-profile or RISC-V `mtvec`; optional CMSIS `svd_xml` names),
  `inspect_firmware_mmio` (peripheral addresses accessed by raw code at a known
  `base_address`, via literal-pool loads or split-immediate pairs; optional
  `svd_xml`; page `firmware-mmio` views), `inspect_esp_nvs` (ESP-IDF NVS;
  encrypted entries are not decrypted).
- Caller-supplied YARA rules: `inspect_yara_matches` runs the installed `yara`;
  cite file and rule digests. `coverage.status: "partial"` counts unlisted string
  matches; raise `max_matches`. Fix a rule that fails to compile rather than
  retrying.
- Apple app resources: `open_bundle_resources`, then `inspect_plist`,
  `decode_interface_builder`, `inspect_asset_catalog`, or `inspect_keyed_archive`.

A missing table or section is observed absence of that declaration, not proof
the artifact never carried it. Declared metadata is not authenticated, and
recovered identities stay scoped to the artifact SHA-256.

## Native targets

After `open_binary`, use focused search, procedure, or function tools directly.
Use `binary_overview` when metadata or inventory context helps. Prefer literal
search, names, decompilation, callers, callees, and cross-references. Addresses
and pseudocode are analysis observations, not original source. Provider
unavailability and unsupported metadata remain unknown rather than false.

Over MCP, `analyze_function` replies with a summary; its
`normalized_result.parent_evidence_id` is the retained dossier. Page facets with
`view: {kind: "native", facet: "value_flow_operations", offset: 0, limit: 32}`
(also pseudocode, assembly, basic blocks, callers/callees, references, strings).
Null counts mark facets the provider did not record. For large pseudocode, call
`procedure_pseudo_code` with `detail: "summary"` and page facet `pseudocode`
(offsets count UTF-16 units; follow `coverage.next_offset`). `get_call_graph`,
callers/callees, and `resolve_containing_procedure` also accept summary, paging
`native-observation` and `native-context` views from the parent Evidence ID.

`binary_session` with `{}` returns a compact summary: the open target, selected
provider, and `result.tool_availability` grouped by status (expand each group's
`names`, inheriting inventory-level requirements unless overridden).
`omitted_fields` lists what is left out; `{"detail": "complete"}` adds
remediation, candidate capabilities, and effect/annotation flags (listed flags
true, omitted known flags false). `analysis_provider_binding` names the
selected provider.

For release comparisons on one MCP connection, retained `list_procedures`
Evidence IDs survive target switches and `close_binary`; for a new process,
export the complete bundle (with its source closure) and import it there.
`reset_investigation` clears retained records (optional `save_path` first). Then
`match_native_functions` (unique exact names, optional body bytes); pass an
`analyze_function` summary as its `parent_evidence_id` reference. Unpaired
observations do not prove additions or removals; analyze only the chosen pairs
with `compare_functions`, then aggregate by exact `retained-evidence` IDs with
`find_changed_behavior` (static differences stay behavior candidates). On a
matching representation refusal, raise `native.matching_representation_bytes`
(default 96 MiB) per `details.limit` and retry unchanged; do not split
inventories, which changes name/body uniqueness.

Ghidra: a first-query `provider_timeout` covers import and auto-analysis
(default 330000 ms); when the error names `ghidra.startup_timeout_ms` or
`ghidra.decompile_timeout_seconds`, raise it with `update_analysis_settings` and
retry. A timeout never establishes absence of code. To find a known constant or
instruction idiom, use `search_instructions` (`scalar`, `mnemonic`, `operand`)
instead of decompiling everything; it does not combine constants split across
instructions, so no match is not absence, and `truncated: true` means continue
with `next_cursor`. `inspect_procedure_hardware_instructions` lists a
procedure's non-MMIO hardware channels (system registers, CSRs, coprocessor
moves, port I/O, MSRs). `read_bytes` reads
initialized analysis memory, not a running process; check `returned_bytes` and
`complete`, and never zero-fill an incomplete read. `address_to_file_offset`
anchors one address, not a whole table; loader fixups can differ from file bytes.

Ghidra edits are ephemeral unless `REA_GHIDRA_CHECKPOINT_DIR` (a private absolute
directory) was set when REA started; then opens restore compatible saved
Programs and `close_binary` saves edits. `binary_session` capability
`shared_limitations` says which mode is active; do not assume a restore
happened. To reuse a caller's project, set `REA_GHIDRA_PROJECT_PATH` (`.gpr`)
and optionally `REA_GHIDRA_PROGRAM_NAME`, then restart; REA opens a read-only
verified copy, so edits are unavailable and prior analysis completeness is
unknown.

## DOS MZ, COM, and raw images

For an admitted DOS MZ target, use `inspect_native_load_image` to check loaded
bytes, file mappings, relocations and the entry; keep `mismatch` and
`unsupported` explicit. Large reports take `detail: "summary"` and page
`native-load-image` collections. Headerless DOS COM opens with `format: "dos-com"`
and no loader or base: Ghidra ComLoader records `load_address: "0000:0100"` plus
a zero-filled PSP placeholder; a rejected image falls back to `BinaryLoader` at
`1000:0100` with `loader_fallback.reason`. PSP contents and stack stay unmodeled.
Other headerless firmware opens with `format: "raw-binary"`, `architecture`, and
`entry_point` (Ghidra only). A Cortex-M dump adds `architecture_variant`
(`armv6-m` through `armv8.1-m.main`) and `base_address`, each requiring the
other; omit `entry_point` to take Reset from the vector table
(`vector_table_address` when a header precedes it). An odd entry is refused, and
big-endian ARM is unsupported. `8051` maps one image of at most 64 KiB: split a
banked image and open each bank at its code address. Bank-switch thunks and Keil
switch arms need function seeds through `REA_GHIDRA_SEED_FILE` (path fixed at
server start); pattern-derived seeds are inferences to confirm in disassembly.
Ghidra pseudocode also accepts
`procedure: "file-offset:0x..."`; never assume an offset plus image base is an
analysis address. Function body ranges use inclusive ends and can contain gaps.
For packed targets, retain both identities; decompiling an unpacking stub does
not recover the unpacked program.

## Managed PE/CLI

Start with `inspect_managed_artifact`; it is execution-free, so never claim it
loaded, reflected, executed, or resolved the assembly. For large assemblies use
`detail: "summary"`, then `view: {kind: "managed", collection: "attributes", ...}`
(`references`, `resources`, `attributes`). For one type, call
`inspect_managed_members` with `detail: "summary"` and `type_names`, then page
`kind: "managed-members"` collections, narrowing with exact `names` and
`declaring_types` filters (check `unresolved_filter_rows` before reading an
empty match as absence). The `unresolved_definitions` collection pages TypeDef
and MethodDef coordinates whose names failed to decode. Returned-row exhaustion does not prove
complete metadata.

`inventory_managed_features` lists defined enums, constants passed for enum
parameters, and GUID literals with method token and IL offset; these survive
obfuscation and lead to feature code (run it on a localization or contracts
assembly to name enums defined there). `recover_protobuf_descriptors` decodes
Google.Protobuf `<File>Reflection` base64 literals into packages, messages,
services and a FileDescriptorSet usable as a capture's `descriptor_set_path`;
an empty result does not prove protobuf is unused.

### .NET resources and BAML

An assembly with a CLI Resources directory inventories as `dotnet-assembly`
through `inspect_artifact`: each embedded ManifestResource is a member (linked
resources are named only). Extract `<Assembly>.g.resources` and inspect it as a
resource set (magic `0xBEEFCACE`): members are stored ranges, primitives carry a
decoded `value`, and serialized objects (`value_kind: "serialized"`) are never
deserialized, so do not claim their contents. `name_hash_matches` or
`name_hashes_sorted` false means runtime name lookups fail. `inspect_baml`
decodes an extracted `.baml` view (element tree, `x:Name`, keys, connection IDs,
property values, `Binding` paths, resource keys); geometry and system resource
keys are named, not decoded.

### .NET NativeAOT

NativeAOT binaries contain native machine code, so CIL decompilers cannot
recover method bodies. When managed metadata is absent, route to native analysis
rather than claiming source recovery, and describe output as pseudocode. Identify
images (PE, ELF, or Mach-O) by bytes and loader metadata, not suffixes. REA has
a built-in read-only parser for x64 PE with .NET 8 RTR 9.1 metadata; read frozen
literals from its report, since `search_strings` omits them. Recovered types are
not original C# source.

## Packages and extraction

Use `inspect_artifact` for bundles, archives, ZIP/APK/IPA/MSIX/AppX, ASAR, DMG,
PyInstaller executables, Godot PCK, UnityFS AssetBundles, WeChat `.wxapkg`,
U-Boot uImage, Android boot/vendor_boot images, Android OTA `payload.bin`,
iNES and NES 2.0, Nintendo DS, Nintendo 64, Game Boy/GBA and Mega Drive/Genesis
ROMs, PlayStation `PS-X EXE`, Switch NSO/NRO, ESP32 app/flash images, MCUboot,
Lua 5.1-5.4 `luac` chunks, MetaTrader `.ex4`/`.ex5`, macOS flat `.pkg`, ISO 9660, uClinux bFLT,
Android DTBO, sparse and `vbmeta` images, UBI, Qualcomm MBN, Image4, Bun `--compile` and
`deno compile` executables when the graph and findings help; request
`detail: "summary"` for large inventories and cite graph manifest IDs. For an
IPA or macOS `.app`, `project_apple_application_graph` reports nested bundles by
path convention (read the listed plists to confirm), and `trace_dylib_resolution`
follows `@rpath` loads after `open_binary`. Route JavaScript extracted from
Bun or Deno executables to `analyze_javascript_application`; bytecode and
encrypted payloads (wxapkg `V1MMWX`, encrypted UnityFS) are not decoded, and
iNES PRG/CHR units are not mapper bank maps. Android boot and OTA signatures are
not verified; compressed boot payloads stay stored (extract `dtb` for
`inspect_devicetree`), and OTA delta operations are inventoried, not rebuilt.

The newer containers follow the same rule: signatures, certificates and Verified
Boot digests are recorded, not verified, and encrypted or unsupported payloads
stay stored. Installer and package scripts are never executed. An ISO walks one
tree (`name_source`), so coverage is `unknown` when another exists. A UBI volume
with a missing LEB has unavailable content. Console ROM checksum or range
mismatches leave coverage `unknown`. Extract uncompressed DTBO entries for
`inspect_devicetree`; open bFLT `text.bin` as `raw-binary` with a chosen
architecture, and Mega Drive `program.bin` as `m68k` with `entry_point`
`rom.bus_start`. REA does not open the Nintendo 64 or PlayStation image as MIPS.
MetaTrader bodies and Lua constants are stored, not decrypted, decompiled or
disassembled (LuaJIT is not recognized); recovering MQL source means reporting
header facts and saying the body is not decoded. Encrypted MCUboot payloads are
not extracted; open an unencrypted `payload.bin` as `raw-binary` at the
post-header slot address. ESP8266 images are never detected: when the user
names the chip, pass `format: "esp8266-image"` to `open_binary` (segments stay
`unknown`).

`extract_artifact` materializes the active target's regular files into a fresh
REA-chosen temporary directory; symlinks and encrypted entries stay inventory
facts. DMG extraction is unavailable, and DMG traversal mounts read-only only on
macOS. Use `inspect_byte_entropy` to triage ranges before extraction. Intel
HEX, S-record, UF2, and DfuSe are containers: extract each address region, then
open it as `raw-binary` with its start address as `entry_point`.

`annotate_native_function` (name, C prototype `signature`, entry comments),
`define_native_data_types`, and `set_address_name` edit the Ghidra database:
original bytes are unchanged and edits invalidate immutable snapshots. Close
saves them only in checkpoint mode; a provider switch or different target can
discard them. Batch renames that collide are rejected per address in
`raw_result.failures`. For before/after `compare_functions`, capture
`analyze_function` Evidence around the edit; renamed entries match as
`same-entry`. Asserted layouts and prototypes are your hypothesis
(`signature_source: user_defined`), not recovered facts; confirm each offset
against the instructions.

<!-- upstream: morluto/rea@57fb885 .agents/skills/reverse-engineer-anything/references/native-and-artifacts.md -->
