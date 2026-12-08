extends SceneTree

var tests_root := "res://tests"
var target_file := ""
var files_manifest_path := ""
var report_path := ""
var filter_text := ""
var unit_binding: Dictionary = {}
var cases: Array[Dictionary] = []
var started_msec := 0
var progress_sequence := 0
var total_case_count := 0
var total_case_count_known := false
var discovered_case_count := 0
var current_case: Variant = null
var _error_logger: Variant = null

func _init() -> void:
	started_msec = Time.get_ticks_msec()
	_parse_arguments(OS.get_cmdline_user_args())
	if report_path.is_empty() or not _valid_unit_binding(unit_binding):
		printerr("GDECK_UNIT_ERROR A bound report path is required")
		_exit(2)
		return
	if str(unit_binding.get("output_path", "")) != report_path:
		printerr("GDECK_UNIT_ERROR Unit output binding mismatch")
		_exit(2)
		return
	# Defer until SceneTree + Autoloads are ready (Godot 4 --script path).
	call_deferred("_execute_tests")

func _exit(code: int) -> void:
	_remove_error_logger()
	quit(code)

func _install_error_logger() -> void:
	if not ClassDB.class_exists("Logger") or not OS.has_method("add_logger"):
		return
	var logger_script := GDScript.new()
	logger_script.source_code = """extends Logger
var _mutex := Mutex.new()
var errors: Array[Dictionary] = []

func _log_error(function: String, file: String, line: int, code: String, rationale: String, _editor_notify: bool, error_type: int, _script_backtraces: Array) -> void:
	if error_type == 1:
		return
	_mutex.lock()
	if errors.size() < 64:
		errors.append({
			"function": function,
			"file": file,
			"line": line,
			"code": code,
			"rationale": rationale,
			"error_type": error_type,
		})
	_mutex.unlock()

func drain_errors() -> Array[Dictionary]:
	_mutex.lock()
	var snapshot := errors.duplicate(true)
	errors.clear()
	_mutex.unlock()
	return snapshot
"""
	if logger_script.reload() != OK or not logger_script.can_instantiate():
		return
	_error_logger = logger_script.new()
	if _error_logger != null:
		OS.call("add_logger", _error_logger)

func _remove_error_logger() -> void:
	if _error_logger != null and OS.has_method("remove_logger"):
		OS.call("remove_logger", _error_logger)
	_error_logger = null

func _drain_logged_errors() -> Array[Dictionary]:
	if _error_logger == null:
		return []
	var drained: Variant = _error_logger.call("drain_errors")
	if drained is Array:
		var typed: Array[Dictionary] = []
		for item in drained:
			if item is Dictionary:
				typed.append(item)
		return typed
	return []

func _is_compile_logged_error(err: Dictionary) -> bool:
	var code_text := str(err.get("code", ""))
	var rationale_text := str(err.get("rationale", ""))
	return code_text.begins_with("Parse Error:") or code_text.begins_with("Compile Error:") \
		or rationale_text.begins_with("Parse Error:") or rationale_text.begins_with("Compile Error:")

func _format_logged_error(err: Dictionary) -> String:
	var code_text := str(err.get("code", "")).strip_edges()
	var rationale_text := str(err.get("rationale", "")).strip_edges()
	var detail := rationale_text if not rationale_text.is_empty() else code_text
	if detail.is_empty():
		detail = "Godot reported an engine or script error"
	var file_path := str(err.get("file", "")).strip_edges()
	var line_number := int(err.get("line", 0))
	if not file_path.is_empty() and line_number > 0:
		return "%s (%s:%d)" % [detail, file_path, line_number]
	return detail

func _load_files_manifest(manifest_path: String) -> Array[String]:
	var result: Array[String] = []
	if not FileAccess.file_exists(manifest_path):
		return result
	var content := FileAccess.get_file_as_string(manifest_path)
	for raw_line in content.split("\n"):
		var cleaned := raw_line.strip_edges()
		if not cleaned.is_empty():
			result.append(cleaned)
	return result

func _execute_tests() -> void:
	_install_error_logger()
	var files: Array[String] = []
	if not files_manifest_path.is_empty():
		files = _load_files_manifest(files_manifest_path)
	elif not target_file.is_empty():
		files.append(target_file)
	else:
		_discover_tests(tests_root, files)
		files.sort()
	var plan := _prescan_test_files(files)
	if not _publish_report(false):
		_exit(6)
		return
	for entry in plan:
		if not _run_planned_file(entry):
			_exit(6)
			return
	current_case = null
	if not _publish_report(true):
		_exit(6)
		return
	var failed := cases.filter(func(item: Dictionary): return not bool(item.passed)).size()
	if failed == 0:
		print("GDECK_UNIT_PASSED cases=%d" % cases.size())
		_exit(0)
	else:
		print("GDECK_UNIT_FAILED failed=%d total=%d" % [failed, cases.size()])
		_exit(5)

func _parse_arguments(args: PackedStringArray) -> void:
	for argument in args:
		if argument.begins_with("--tests="):
			tests_root = argument.trim_prefix("--tests=")
		elif argument.begins_with("--file="):
			target_file = argument.trim_prefix("--file=")
		elif argument.begins_with("--files-manifest="):
			files_manifest_path = argument.trim_prefix("--files-manifest=")
		elif argument.begins_with("--report="):
			report_path = argument.trim_prefix("--report=")
		elif argument.begins_with("--filter="):
			filter_text = argument.trim_prefix("--filter=").to_lower()
		elif argument.begins_with("--gdeck-unit-binding="):
			var encoded := argument.trim_prefix("--gdeck-unit-binding=").replace("-", "+").replace("_", "/")
			while encoded.length() % 4 != 0:
				encoded += "="
			var decoded := Marshalls.base64_to_utf8(encoded)
			var parsed = JSON.parse_string(decoded)
			if parsed is Dictionary:
				unit_binding = parsed

func _valid_hex_identity(value: Variant) -> bool:
	if not value is String or value.length() != 64:
		return false
	for character in value:
		if not character in "0123456789abcdef":
			return false
	return true

func _valid_unit_binding(value: Dictionary) -> bool:
	return int(value.get("schema_version", 0)) == 1 \
		and _valid_hex_identity(value.get("invocation_identity")) \
		and _valid_hex_identity(value.get("owner_nonce")) \
		and _valid_hex_identity(value.get("runtime_arguments_sha256")) \
		and str(value.get("project", "")).is_absolute_path() \
		and str(value.get("output_path", "")).is_absolute_path() \
		and int(value.get("timeout_ms", 0)) > 0

func _discover_tests(directory_path: String, output: Array[String]) -> void:
	var directory := DirAccess.open(directory_path)
	if directory == null:
		return
	directory.list_dir_begin()
	var entry := directory.get_next()
	while not entry.is_empty():
		if entry.begins_with("."):
			entry = directory.get_next()
			continue
		var child := directory_path.path_join(entry)
		if directory.current_is_dir():
			_discover_tests(child, output)
		elif entry.ends_with("_test.gd"):
			output.append(child)
		entry = directory.get_next()
	directory.list_dir_end()

func _collect_script_method_names(script: Script) -> Dictionary:
	var seen: Dictionary = {}
	var current: Script = script
	while current != null:
		for method in current.get_script_method_list():
			var method_name := str(method.get("name", ""))
			if not method_name.is_empty():
				seen[method_name] = true
		current = current.get_base_script()
	return seen

func _prescan_test_files(files: Array[String]) -> Array[Dictionary]:
	var plan: Array[Dictionary] = []
	var planned_total := 0
	for path in files:
		_drain_logged_errors()
		var script = load(path)
		var load_errors := _drain_logged_errors()
		if script == null:
			plan.append({"path": path, "kind": "test_load", "errors": load_errors})
			planned_total += 1
			continue
		if script is GDScript and not script.can_instantiate():
			plan.append({"path": path, "kind": "compile_error", "errors": load_errors})
			planned_total += 1
			continue
		if not script is Script:
			plan.append({"path": path, "kind": "test_contract", "errors": load_errors})
			planned_total += 1
			continue
		var all_methods := _collect_script_method_names(script)
		if not all_methods.has("_begin_test") or not all_methods.has("_result"):
			plan.append({"path": path, "kind": "test_contract", "errors": load_errors})
			planned_total += 1
			continue
		var methods: Array[String] = []
		for method_name in all_methods.keys():
			var name_text := str(method_name)
			var full_name := "%s::%s" % [path, name_text]
			if name_text.begins_with("test_") and (filter_text.is_empty() or filter_text in full_name.to_lower()):
				methods.append(name_text)
		methods.sort()
		plan.append({"path": path, "kind": "ok", "script": script, "methods": methods, "errors": load_errors})
		planned_total += methods.size()
	discovered_case_count = planned_total
	total_case_count = planned_total
	total_case_count_known = true
	return plan

func _case_progress(ordinal: int) -> Dictionary:
	return {"ordinal": ordinal, "token": "case-%04d" % ordinal}

func _append_synthetic_failure(path: String, case_name: String, failure_kind: String, default_message: String, logged_errors: Array) -> bool:
	var ordinal := cases.size() + 1
	current_case = _case_progress(ordinal)
	if not _publish_report(false):
		return false
	var failures: Array[String] = []
	var failure_details: Array[Dictionary] = []
	if logged_errors.is_empty():
		failures.append(default_message)
		failure_details.append({"assertion": failure_kind})
	else:
		for err in logged_errors:
			if err is Dictionary:
				failures.append(_format_logged_error(err))
				failure_details.append({
					"assertion": failure_kind,
					"file": str(err.get("file", "")),
					"line": int(err.get("line", 0)),
				})
	cases.append({
		"name": case_name,
		"file": path,
		"passed": false,
		"assertions": 0,
		"failures": failures,
		"failure_details": failure_details,
		"failure_kind": failure_kind,
		"duration_ms": 0,
	})
	current_case = null
	print("GDECK_UNIT_CASE FAIL ordinal=%d" % ordinal)
	return _publish_report(false)

func _run_planned_file(entry: Dictionary) -> bool:
	var path := str(entry.get("path", ""))
	var kind := str(entry.get("kind", ""))
	var load_errors: Array = entry.get("errors", [])
	if kind == "test_load":
		return _append_synthetic_failure(path, path, "test_load", "Cannot load test script", load_errors)
	if kind == "compile_error":
		return _append_synthetic_failure(path, path, "compile_error", "Test script failed to compile or cannot be instantiated", load_errors)
	if kind == "test_contract":
		return _append_synthetic_failure(path, path, "test_contract", "Test script must extend FlightDeckTest", load_errors)
	var methods: Array = entry.get("methods", [])
	if methods.is_empty():
		return true
	var script: Script = entry.get("script")
	_drain_logged_errors()
	var instance = script.new()
	var init_errors := _drain_logged_errors()
	if instance == null or not instance.has_method("_begin_test") or not instance.has_method("_result"):
		for method_name in methods:
			if not _append_synthetic_failure(path, str(method_name), "compile_error" if not init_errors.is_empty() else "test_contract", "Test script could not be instantiated", init_errors):
				return false
		return true
	for method_name in methods:
		var name_text := str(method_name)
		var ordinal := cases.size() + 1
		current_case = _case_progress(ordinal)
		if not _publish_report(false):
			return false
		_drain_logged_errors()
		var case_started := Time.get_ticks_usec()
		instance._begin_test()
		if instance.has_method("before_each"):
			instance.call("before_each")
		instance.call(name_text)
		if instance.has_method("after_each"):
			instance.call("after_each")
		var logged_errors := _drain_logged_errors()
		var result: Dictionary = instance._result()
		result["name"] = name_text
		result["file"] = path
		if not logged_errors.is_empty():
			result["passed"] = false
			var has_compile_error := false
			for err in logged_errors:
				result["failures"].append(_format_logged_error(err))
				var err_kind := "compile_error" if _is_compile_logged_error(err) else "runtime_error"
				if err_kind == "compile_error":
					has_compile_error = true
				result["failure_details"].append({
					"assertion": err_kind,
					"file": str(err.get("file", "")),
					"line": int(err.get("line", 0)),
				})
			result["failure_kind"] = "compile_error" if has_compile_error else "runtime_error"
		else:
			result["failure_kind"] = "none" if bool(result.passed) else "assertion"
		result["duration_ms"] = float(Time.get_ticks_usec() - case_started) / 1000.0
		cases.append(result)
		current_case = null
		print("GDECK_UNIT_CASE %s ordinal=%d" % ["PASS" if result.passed else "FAIL", ordinal])
		if not _publish_report(false):
			return false
	return true

func _progress() -> Dictionary:
	return {
		"sequence": progress_sequence,
		"elapsed_ms": Time.get_ticks_msec() - started_msec,
		"completed_cases": cases.size(),
		"total_cases": total_case_count if total_case_count_known else null,
		"current_case": current_case,
	}

func _terminal_report() -> Dictionary:
	var passed := cases.filter(func(item: Dictionary): return bool(item.passed)).size()
	var assertion_count := 0
	for item in cases:
		assertion_count += int(item.assertions)
	var report := {
		"schema_version": 2,
		"complete": true,
		"unit_binding": unit_binding,
		"flight_deck_version": "1.6.9",
		"godot_version": Engine.get_version_info().get("string", "unknown"),
		"tests_root": tests_root,
		"filter": filter_text,
		"status": "passed" if passed == cases.size() else "failed",
		"summary": {
			"total": cases.size(),
			"passed": passed,
			"failed": cases.size() - passed,
			"assertions": assertion_count,
			"duration_ms": Time.get_ticks_msec() - started_msec,
		},
		"cases": cases,
	}
	if not target_file.is_empty():
		report["file"] = target_file
	return report

func _incomplete_report() -> Dictionary:
	return {
		"schema_version": 2,
		"complete": false,
		"unit_binding": unit_binding,
		"progress": _progress(),
	}

func _existing_report_is_owned() -> bool:
	if not FileAccess.file_exists(report_path):
		return true
	var parsed = JSON.parse_string(FileAccess.get_file_as_string(report_path))
	if not parsed is Dictionary or not parsed.get("unit_binding") is Dictionary:
		return false
	var existing: Dictionary = parsed.unit_binding
	for key in ["schema_version", "invocation_identity", "owner_nonce", "project", "output_path", "timeout_ms", "runtime_arguments_sha256"]:
		if existing.get(key) != unit_binding.get(key):
			return false
	return true

func _publish_report(complete: bool) -> bool:
	progress_sequence += 1
	var report := _terminal_report() if complete else _incomplete_report()
	DirAccess.make_dir_recursive_absolute(report_path.get_base_dir())
	var temporary_path := "%s.%s.tmp" % [report_path, str(unit_binding.owner_nonce).left(16)]
	var file := FileAccess.open(temporary_path, FileAccess.WRITE)
	if file == null:
		printerr("GDECK_UNIT_ERROR Cannot open private Unit report snapshot")
		return false
	file.store_string(JSON.stringify(report, "  "))
	file.flush()
	file = null
	FileAccess.set_unix_permissions(temporary_path, 384)
	if not _existing_report_is_owned():
		DirAccess.remove_absolute(temporary_path)
		printerr("GDECK_UNIT_ERROR Unit report ownership changed before publication")
		return false
	var rename_error := DirAccess.rename_absolute(temporary_path, report_path)
	if rename_error != OK:
		DirAccess.remove_absolute(temporary_path)
		printerr("GDECK_UNIT_ERROR Cannot atomically publish Unit report snapshot code=%d" % rename_error)
		return false
	if complete:
		print("GDECK_UNIT_REPORTED")
	return true
