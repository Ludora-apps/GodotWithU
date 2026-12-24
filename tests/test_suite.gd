extends SceneTree
## Headless test suite for GodotWithU v0.8.0+:
## - Compilation check of all addon scripts (including auth_client.gd)
## - Path validation & sync exclusions security tests
## - Node whitelist & inline resource security tests
## - Gzip compression/decompression tests
## - LockOverlay zero-idle-process check
## - CRDT convergence fuzz test (3 peers, 3000+ concurrent ops)
## - CRDT personal Ctrl+Z / Ctrl+Y undo/redo isolation tests

const ActionSerializer = preload("res://addons/godot_with_u/actions/action_serializer.gd")
const ActionInterceptor = preload("res://addons/godot_with_u/actions/action_interceptor.gd")
const CRDTTextBuffer = preload("res://addons/godot_with_u/crdt/crdt_text_buffer.gd")
const ScriptInterceptor = preload("res://addons/godot_with_u/crdt/script_interceptor.gd")
const LockOverlay = preload("res://addons/godot_with_u/locking/lock_overlay.gd")
const GodotWithU = preload("res://addons/godot_with_u/godot_with_u.gd")

var _passed := 0
var _failed := 0


func _check(cond: bool, msg: String) -> void:
	if cond:
		_passed += 1
	else:
		_failed += 1
		push_error("FAIL: " + msg)
		print("FAIL: " + msg)


func _init() -> void:
	_test_all_scripts_load()
	_test_security_paths()
	_test_security_node_whitelist()
	_test_security_inline_resources()
	_test_security_token_transport()
	_test_gzip_roundtrip()
	_test_lock_overlay_no_process()
	_test_crdt_convergence_fuzz()
	_test_crdt_personal_undo_redo()

	print("GodotWithU headless tests: %d passed, %d failed" % [_passed, _failed])
	quit(0 if _failed == 0 else 1)


func _test_all_scripts_load() -> void:
	var paths := [
		"res://addons/godot_with_u/godot_with_u.gd",
		"res://addons/godot_with_u/actions/action_serializer.gd",
		"res://addons/godot_with_u/actions/action_interceptor.gd",
		"res://addons/godot_with_u/auth/auth_client.gd",
		"res://addons/godot_with_u/crdt/crdt_text_buffer.gd",
		"res://addons/godot_with_u/crdt/script_interceptor.gd",
		"res://addons/godot_with_u/crdt/ghost_cursor_overlay.gd",
		"res://addons/godot_with_u/locking/lock_manager.gd",
		"res://addons/godot_with_u/locking/lock_overlay.gd",
		"res://addons/godot_with_u/sync/network_manager.gd",
		"res://addons/godot_with_u/ui/godot_with_u_dock.gd",
	]
	for p in paths:
		var scr := ResourceLoader.load(p, "GDScript")
		_check(scr != null and scr is Script, "Script should load cleanly: " + p)


func _test_security_paths() -> void:
	_check(ActionSerializer.is_allowed_sync_path("res://player.gd"), "allow res://player.gd")
	_check(ActionSerializer.is_allowed_sync_path("res://scenes/level1.tscn"), "allow scene")
	_check(ActionSerializer.is_allowed_sync_path("res://shaders/water.gdshader"), "allow shader")
	_check(ActionSerializer.is_allowed_sync_path("res://art/hero.png"), "allow png")

	_check(not ActionSerializer.is_allowed_sync_path("/etc/passwd"), "reject /etc/passwd")
	_check(not ActionSerializer.is_allowed_sync_path("user://evil.gd"), "reject user://")
	_check(not ActionSerializer.is_allowed_sync_path("res://../escape.gd"), "reject .. traversal")
	_check(not ActionSerializer.is_allowed_sync_path("res://a\\b.gd"), "reject backslash")
	_check(not ActionSerializer.is_allowed_sync_path("res://a:b.gd"), "reject extra colon")
	_check(not ActionSerializer.is_allowed_sync_path("res://project.godot"), "reject project.godot")
	_check(not ActionSerializer.is_allowed_sync_path("res://addons/godot_with_u/godot_with_u.gd"), "reject addons/")
	_check(not ActionSerializer.is_allowed_sync_path("res://.git/config"), "reject .git/")
	_check(not ActionSerializer.is_allowed_sync_path("res://.godot/imported/a.res"), "reject .godot/")
	_check(not ActionSerializer.is_allowed_sync_path("res://payload.sh"), "reject .sh extension")
	_check(not ActionSerializer.is_allowed_sync_path("res://payload.exe"), "reject .exe extension")

	_check(ActionSerializer.is_allowed_sync_path("res://scripts/a.gd", ActionSerializer.SCRIPT_SYNC_EXTENSIONS), "allow .gd for script_attach")
	_check(not ActionSerializer.is_allowed_sync_path("res://scenes/a.tscn", ActionSerializer.SCRIPT_SYNC_EXTENSIONS), "reject .tscn for script_attach")
	_check(not ActionSerializer.is_allowed_sync_path("res://addons/x/a.gd", ActionSerializer.SCRIPT_SYNC_EXTENSIONS), "reject addons script_attach")


func _test_security_node_whitelist() -> void:
	_check(ActionInterceptor._is_safe_node_type("Node"), "allow exact Node")
	_check(ActionInterceptor._is_safe_node_type("Node2D"), "allow Node2D")
	_check(ActionInterceptor._is_safe_node_type("Sprite2D"), "allow Sprite2D")
	_check(ActionInterceptor._is_safe_node_type("Node3D"), "allow Node3D")
	_check(ActionInterceptor._is_safe_node_type("MeshInstance3D"), "allow MeshInstance3D")
	_check(ActionInterceptor._is_safe_node_type("Control"), "allow Control")
	_check(ActionInterceptor._is_safe_node_type("Button"), "allow Button")
	_check(ActionInterceptor._is_safe_node_type("SubViewport"), "allow SubViewport")
	_check(ActionInterceptor._is_safe_node_type("Timer"), "allow Timer")

	_check(not ActionInterceptor._is_safe_node_type("HTTPRequest"), "block HTTPRequest")
	_check(not ActionInterceptor._is_safe_node_type("EditorPlugin"), "block EditorPlugin")
	_check(not ActionInterceptor._is_safe_node_type("FileDialog"), "block FileDialog")
	_check(not ActionInterceptor._is_safe_node_type("Window"), "block Window")
	_check(not ActionInterceptor._is_safe_node_type("MultiplayerSpawner"), "block MultiplayerSpawner")
	_check(not ActionInterceptor._is_safe_node_type("Object"), "block Object")
	_check(not ActionInterceptor._is_safe_node_type("NotARealClass"), "block unknown class")
	_check(ActionInterceptor.is_valid_remote_node_name("Player2D"), "allow valid node name")
	_check(not ActionInterceptor.is_valid_remote_node_name("bad/name"), "block slash in node name")
	_check(not ActionInterceptor.is_valid_remote_node_name("bad:name"), "block colon in node name")
	_check(not ActionInterceptor.is_valid_remote_node_name("bad@name"), "block at in node name")
	_check(not ActionInterceptor.is_valid_remote_node_name(""), "block empty node name")


func _test_security_inline_resources() -> void:
	var gd_payload := {
		"__gwu_kind": "inline_resource",
		"resource_type": "GDScript",
		"properties": {"source_code": "@tool\nextends Node\n"},
	}
	var res_gd := ActionSerializer.decode_property_value(gd_payload)
	_check(not bool(res_gd.get("ok", true)), "block inline GDScript instantiation")

	var ps_payload := {
		"__gwu_kind": "inline_resource",
		"resource_type": "PackedScene",
		"properties": {},
	}
	var res_ps := ActionSerializer.decode_property_value(ps_payload)
	_check(not bool(res_ps.get("ok", true)), "block inline PackedScene instantiation")

	var bad_path_payload := {
		"__gwu_kind": "resource_path",
		"resource_path": "/etc/passwd",
		"resource_type": "Resource",
	}
	var res_bad := ActionSerializer.decode_property_value(bad_path_payload)
	_check(not bool(res_bad.get("ok", true)), "block unsafe resource_path")

	var shape_payload := {
		"__gwu_kind": "inline_resource",
		"resource_type": "RectangleShape2D",
		"properties": {"size": Vector2(48, 96)},
	}
	var res_shape := ActionSerializer.decode_property_value(shape_payload)
	_check(bool(res_shape.get("ok", false)), "allow safe RectangleShape2D inline resource")
	if bool(res_shape.get("ok", false)):
		var shape := res_shape.get("value") as RectangleShape2D
		_check(shape != null and shape.size == Vector2(48, 96), "RectangleShape2D size preserved")


func _test_gzip_roundtrip() -> void:
	var sample_text := ""
	for i in range(100):
		sample_text += "func move_player_%d(delta: float) -> void:\n\tposition.x += delta * 100.0\n" % i
	var raw := sample_text.to_utf8_buffer()
	var packed := ActionSerializer.compress_bytes(raw, "gd")
	_check(bool(packed.get("gzip", false)), "large .gd should gzip compress")
	_check((packed.get("data") as PackedByteArray).size() < raw.size(), "gzipped buffer should be smaller")

	var unpacked := ActionSerializer.decompress_bytes(packed.get("data"), true, 1024 * 1024)
	_check(bool(unpacked.get("ok", false)), "gzip decompress should succeed")
	_check(unpacked.get("data") == raw, "gzip roundtrip matches byte-for-byte")

	var png_packed := ActionSerializer.compress_bytes(raw, "png")
	_check(not bool(png_packed.get("gzip", true)), ".png should skip gzip")

	var tiny_packed := ActionSerializer.compress_bytes("hi".to_utf8_buffer(), "gd")
	_check(not bool(tiny_packed.get("gzip", true)), "tiny buffer should skip gzip")

	var bad_gz := ActionSerializer.decompress_bytes(PackedByteArray([1, 2, 3, 4]), true, 1024)
	_check(not bool(bad_gz.get("ok", true)), "corrupt gzip rejected")


func _test_lock_overlay_no_process() -> void:
	var overlay := LockOverlay.LockHighlightOverlay.new()
	overlay._ready()
	_check(not overlay.is_processing(), "LockHighlightOverlay must not run _process at 60 FPS")
	overlay.free()


func _test_crdt_convergence_fuzz() -> void:
	seed(424242)
	var peers := [CRDTTextBuffer.new(), CRDTTextBuffer.new(), CRDTTextBuffer.new()]
	peers[0].init("peer_A")
	peers[1].init("peer_B")
	peers[2].init("peer_C")

	var alphabet := "abcdefghijklmnopqrstuvwxyz0123456789\n "
	var pending_ops: Array = [[], [], []]

	for _round in range(1000):
		for p in range(3):
			var buf = peers[p]
			var op: Dictionary = {}
			var cur_len: int = buf.get_length()
			if cur_len == 0 or (randi() % 100) < 65:
				var idx := randi() % (cur_len + 1)
				var ch := alphabet[randi() % alphabet.length()]
				op = buf.local_insert(idx, ch)
			else:
				var idx := randi() % cur_len
				op = buf.local_delete(idx)

			if not op.is_empty():
				for target in range(3):
					if target != p:
						pending_ops[target].append(op.duplicate(true))

		if (_round % 5) == 0:
			for p in range(3):
				pending_ops[p].shuffle()
				var count := mini(pending_ops[p].size(), 6)
				for _i in range(count):
					var op: Dictionary = pending_ops[p].pop_back()
					if op["op"] == "insert":
						peers[p].remote_insert(op)
					else:
						peers[p].remote_delete(op)

	for p in range(3):
		pending_ops[p].shuffle()
		for op in pending_ops[p]:
			if op["op"] == "insert":
				peers[p].remote_insert(op)
				peers[p].remote_insert(op)
			else:
				peers[p].remote_delete(op)
				peers[p].remote_delete(op)

	var t0: String = peers[0].get_text()
	var t1: String = peers[1].get_text()
	var t2: String = peers[2].get_text()
	_check(t0 == t1 and t1 == t2, "All 3 CRDT peers must converge identically after 3000 shuffled concurrent ops")
	_check(t0.length() > 100, "Converged fuzz text should be non-trivial")


func _test_crdt_personal_undo_redo() -> void:
	var si_a := ScriptInterceptor.new()
	si_a._site_id = "peer_A"
	var si_b := ScriptInterceptor.new()
	si_b._site_id = "peer_B"

	var path := "res://test.gd"
	var buf_a := CRDTTextBuffer.new()
	buf_a.init("peer_A")
	var buf_b := CRDTTextBuffer.new()
	buf_b.init("peer_B")
	si_a._buffers[path] = buf_a
	si_b._buffers[path] = buf_b

	var batches_from_a: Array = []
	si_a.crdt_batch_generated.connect(func(ops: Array, sp: String):
		batches_from_a.append(ops)
		si_b.apply_remote_batch(ops, sp)
	)

	var ops_a1: Array[Dictionary] = []
	var inv_a1: Array[Dictionary] = []
	var s1 := "hello "
	for i in range(s1.length()):
		var op: Dictionary = buf_a.local_insert(i, s1[i])
		ops_a1.append(op)
		inv_a1.push_front({
			"kind": "delete_id",
			"site": op["site"],
			"clock": op["clock"],
			"pos": (op["pos"] as Array).duplicate(),
		})
	si_a._record_undo_step(path, inv_a1)
	si_b.apply_remote_batch(ops_a1, path)
	si_a._last_local_edit_ms[path] = -100000

	var ops_b: Array[Dictionary] = []
	var s2 := "world"
	for i in range(s2.length()):
		var op: Dictionary = buf_b.local_insert(buf_b.get_length(), s2[i])
		ops_b.append(op)
	si_a.apply_remote_batch(ops_b, path)
	_check(buf_a.get_text() == "hello world" and buf_b.get_text() == "hello world", "Pre-undo convergence")

	var op_bang: Dictionary = buf_a.local_insert(buf_a.get_length(), "!")
	si_a._record_undo_step(path, [{
		"kind": "delete_id",
		"site": op_bang["site"],
		"clock": op_bang["clock"],
		"pos": (op_bang["pos"] as Array).duplicate(),
	}])
	si_b.apply_remote_batch([op_bang], path)
	_check(buf_a.get_text() == "hello world!" and buf_b.get_text() == "hello world!", "Both have 'hello world!'")

	_check(si_a.undo_local(path), "First undo succeeds")
	_check(buf_a.get_text() == "hello world" and buf_b.get_text() == "hello world", "First undo removes only '!'")

	_check(si_a.undo_local(path), "Second undo succeeds")
	_check(buf_a.get_text() == "world" and buf_b.get_text() == "world", "Second undo leaves B's 'world'")

	_check(si_a.redo_local(path), "First redo succeeds")
	_check(buf_a.get_text() == "hello world" and buf_b.get_text() == "hello world", "First redo restores 'hello '")
	_check(si_a.redo_local(path), "Second redo succeeds")
	_check(buf_a.get_text() == "hello world!" and buf_b.get_text() == "hello world!", "Second redo restores '!'")
	_check(batches_from_a.size() == 4, "4 undo/redo actions emitted 4 single crdt_batch packets")


func _test_security_token_transport() -> void:
	var studio := "https://studio.godaas.org"
	_check(
		GodotWithU.is_secure_token_relay("wss://synchro.godaas.org/ws-relay", studio),
		"allow bearer token on trusted wss:// relay"
	)
	_check(
		not GodotWithU.is_secure_token_relay("ws://synchro.godaas.org/ws-relay", studio),
		"refuse bearer token on plaintext ws:// trusted relay"
	)
	_check(
		GodotWithU.is_secure_token_relay("wss://studio.godaas.org/ws-relay", studio),
		"allow bearer token on same-host wss:// relay"
	)
	_check(
		not GodotWithU.is_secure_token_relay("ws://studio.godaas.org/ws-relay", studio),
		"refuse bearer token on plaintext ws:// same-host relay"
	)
	_check(
		not GodotWithU.is_secure_token_relay("wss://evil.example/ws-relay", studio),
		"refuse bearer token on untrusted remote host"
	)
	_check(
		GodotWithU.is_secure_token_relay("ws://localhost:7655/", studio),
		"allow local ws://localhost development relay"
	)
	_check(
		GodotWithU.is_secure_token_relay("ws://127.0.0.1:7655/", studio),
		"allow local ws://127.0.0.1 development relay"
	)
