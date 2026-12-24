@tool
# No global class_name: loaded by path (preloaded as CRDTTextBufferClass); declaring a
# global class breaks the source-reload fallback on re-enable ("hides a global script class").
extends RefCounted
## A Logoot-style CRDT text buffer using fractional indexing.
##
## Every character is assigned a unique, mathematically sortable ID
## composed of (position: Array[int], site_id: String, clock: int).
## Concurrent inserts at the same location are resolved deterministically
## by comparing site_id, guaranteeing convergence without coordination.
##
## Operations:
##   local_insert(index, char)       -> CRDTOp (for local edits)
##   local_delete(index)             -> CRDTOp (for local edits)
##   delete_atom_by_id(site, clock)  -> CRDTOp (for personal undo/redo)
##   reinsert_at_position(pos, char) -> CRDTOp (for personal undo/redo)
##   remote_insert(op)               -> doc_index or -1
##   remote_delete(op)               -> doc_index or -1
##   get_text()                      -> String

const TAG := "CRDTTextBuffer"

## Boundary positions — all real characters live between these.
const POS_BEGIN := [0]
const POS_END   := [2147483647]   # INT32_MAX
const BASE      := 65536          # 16-bit allocation space per level

# Each atom is a Dictionary:  { "pos": Array[int], "site": String, "clock": int, "char": String }
var _atoms: Array = []        ## Sorted list of character atoms
var _site_id: String = ""     ## This peer's unique identifier
var _clock: int = 0           ## Monotonically increasing logical clock

## O(1) existence check for atoms by (site, clock) pair.
## Key: "site:clock" -> value: true.
var _atom_index: Dictionary = {}

## O(1) tombstone set for deleted atoms so out-of-order delete-before-insert
## packets converge identically across all peers.
var _tombstones: Dictionary = {}


# ═════════════════════════════════════════════════════════════════════
#  Initialization
# ═════════════════════════════════════════════════════════════════════

func init(site_id: String) -> void:
	_site_id = site_id
	_atoms.clear()
	_atom_index.clear()
	_tombstones.clear()
	_clock = 0


func get_atom_at(idx: int) -> Dictionary:
	if idx < 0 or idx >= _atoms.size():
		return {}
	return (_atoms[idx] as Dictionary).duplicate(true)


# ═════════════════════════════════════════════════════════════════════
#  Local Operations -> generate CRDT ops to broadcast
# ═════════════════════════════════════════════════════════════════════

## Insert a character at document index `idx`. Returns the CRDT op dict.
func local_insert(idx: int, ch: String) -> Dictionary:
	idx = clampi(idx, 0, _atoms.size())

	var pos_before: Array = POS_BEGIN if idx == 0 else _atoms[idx - 1]["pos"]
	var pos_after: Array = POS_END if idx >= _atoms.size() else _atoms[idx]["pos"]

	# If concurrent remote inserts yielded identical pos arrays at this boundary,
	# advance past the equal-pos tiebreak group so the allocated position stays
	# strictly ordered between pos_before and pos_after across all peers.
	if _compare_positions(pos_before, pos_after) >= 0:
		var scan := idx
		while scan < _atoms.size() and _compare_positions(pos_before, _atoms[scan]["pos"]) >= 0:
			scan += 1
		idx = scan
		pos_before = POS_BEGIN if idx == 0 else _atoms[idx - 1]["pos"]
		pos_after = POS_END if idx >= _atoms.size() else _atoms[idx]["pos"]

	var new_pos := _alloc_position_between(pos_before, pos_after)
	_clock += 1

	var atom := {
		"pos": new_pos,
		"site": _site_id,
		"clock": _clock,
		"char": ch,
	}

	var insert_idx := _find_insert_index(atom)
	_atoms.insert(insert_idx, atom)
	_atom_index["%s:%d" % [_site_id, _clock]] = true

	return {
		"op": "insert",
		"pos": new_pos,
		"site": _site_id,
		"clock": _clock,
		"char": ch,
	}


## Delete the character at document index `idx`. Returns the CRDT op dict.
func local_delete(idx: int) -> Dictionary:
	if idx < 0 or idx >= _atoms.size():
		return {}

	var atom: Dictionary = _atoms[idx]
	var key := "%s:%d" % [atom["site"], atom["clock"]]
	_atom_index.erase(key)
	_tombstones[key] = true
	_atoms.remove_at(idx)

	return {
		"op": "delete",
		"pos": atom["pos"],
		"site": atom["site"],
		"clock": atom["clock"],
	}


## Delete a specific atom by (site, clock) for personal undo/redo.
## Returns {"op": "delete", "pos", "site", "clock", "char", "_doc_index"} or {} if already gone.
func delete_atom_by_id(site: String, clock: int, pos_hint: Array = []) -> Dictionary:
	var key := "%s:%d" % [site, clock]
	if not _atom_index.has(key):
		return {}

	var target := {"pos": pos_hint, "site": site, "clock": clock}
	var found_idx := -1
	if not pos_hint.is_empty():
		var idx := _find_insert_index(target)
		if idx < _atoms.size() and _atom_equals(_atoms[idx], target):
			found_idx = idx
		elif idx > 0 and _atom_equals(_atoms[idx - 1], target):
			found_idx = idx - 1

	if found_idx == -1:
		for i in range(_atoms.size()):
			if _atom_equals(_atoms[i], target):
				found_idx = i
				break

	if found_idx == -1:
		_atom_index.erase(key)
		return {}

	var atom: Dictionary = _atoms[found_idx]
	_atoms.remove_at(found_idx)
	_atom_index.erase(key)
	_tombstones[key] = true
	return {
		"op": "delete",
		"pos": (atom["pos"] as Array).duplicate(),
		"site": atom["site"],
		"clock": atom["clock"],
		"char": atom["char"],
		"_doc_index": found_idx,
	}


## Re-insert a character at its previous CRDT position (for personal undo/redo).
## Uses a fresh monotonic clock so (site, clock) never collides with deleted IDs,
## while preserving the exact original fractional ordering across multi-char redos.
func reinsert_at_position(pos_hint: Array, ch: String) -> Dictionary:
	if pos_hint.is_empty():
		var fallback := local_insert(0, ch)
		fallback["_doc_index"] = _find_atom_index(
			fallback["pos"], fallback["site"], fallback["clock"]
		)
		return fallback
	_clock += 1
	var new_pos: Array = pos_hint.duplicate()
	var atom := {
		"pos": new_pos,
		"site": _site_id,
		"clock": _clock,
		"char": ch,
	}
	var insert_idx := _find_insert_index(atom)
	_atoms.insert(insert_idx, atom)
	_atom_index["%s:%d" % [_site_id, _clock]] = true
	return {
		"op": "insert",
		"pos": new_pos,
		"site": _site_id,
		"clock": _clock,
		"char": ch,
		"_doc_index": insert_idx,
	}


func _find_atom_index(pos: Array, site: String, clock: int) -> int:
	var target := {"pos": pos, "site": site, "clock": clock}
	var idx := _find_insert_index(target)
	if idx < _atoms.size() and _atom_equals(_atoms[idx], target):
		return idx
	if idx > 0 and _atom_equals(_atoms[idx - 1], target):
		return idx - 1
	return clampi(idx, 0, _atoms.size())


# ═════════════════════════════════════════════════════════════════════
#  Remote Operations -> apply incoming ops from other peers
# ═════════════════════════════════════════════════════════════════════

## Apply a remote insert. Returns the document index where it was placed,
## or -1 if it was a duplicate (already exists).
func remote_insert(op: Dictionary) -> int:
	if not op.has("pos") or not op.has("site") or not op.has("clock") or not op.has("char"):
		push_warning("[%s] Invalid remote insert op: missing fields" % TAG)
		return -1
	if not (op["pos"] is Array) or not (op["site"] is String) or not (op["char"] is String):
		push_warning("[%s] Invalid remote insert op: wrong field types" % TAG)
		return -1

	var remote_clock: int = int(op["clock"])
	if remote_clock >= _clock:
		_clock = remote_clock + 1

	var key := "%s:%d" % [op["site"], remote_clock]
	if _atom_index.has(key) or _tombstones.has(key):
		return -1

	var new_atom := {
		"pos": op["pos"],
		"site": op["site"],
		"clock": remote_clock,
		"char": op["char"],
	}

	var insert_idx := _find_insert_index(new_atom)
	_atoms.insert(insert_idx, new_atom)
	_atom_index[key] = true
	return insert_idx


## Apply a remote delete. Returns the document index that was removed,
## or -1 if the atom was not found (already deleted / out of sync).
func remote_delete(op: Dictionary) -> int:
	if not op.has("site") or not op.has("clock"):
		push_warning("[%s] Invalid remote delete op: missing fields" % TAG)
		return -1

	var remote_clock: int = int(op.get("clock", 0))
	if remote_clock >= _clock:
		_clock = remote_clock + 1

	var key := "%s:%d" % [op["site"], remote_clock]
	_tombstones[key] = true
	if not _atom_index.has(key):
		return -1

	_atom_index.erase(key)

	var target_atom := {
		"pos": op.get("pos", []),
		"site": op["site"],
		"clock": remote_clock,
	}
	var idx := _find_insert_index(target_atom)

	if idx < _atoms.size() and _atom_equals(_atoms[idx], target_atom):
		_atoms.remove_at(idx)
		return idx
	if idx > 0 and _atom_equals(_atoms[idx - 1], target_atom):
		_atoms.remove_at(idx - 1)
		return idx - 1

	for i in range(_atoms.size()):
		if _atom_equals(_atoms[i], target_atom):
			_atoms.remove_at(i)
			return i
	return -1


# ═════════════════════════════════════════════════════════════════════
#  Document Reconstruction
# ═════════════════════════════════════════════════════════════════════

func get_text() -> String:
	var result := PackedStringArray()
	for atom in _atoms:
		result.append(atom["char"])
	return "".join(result)


func get_length() -> int:
	return _atoms.size()


## Export the full buffer state for initial sync to a joining peer.
func export_state() -> Dictionary:
	return {
		"atoms": _atoms.duplicate(true),
		"clock": _clock,
	}


## Import a full buffer state received from the host during initial sync.
func import_state(state: Dictionary) -> void:
	var raw_atoms = state.get("atoms", [])
	_atoms = []
	_atom_index.clear()
	_tombstones.clear()
	if raw_atoms is Array:
		for item in raw_atoms:
			if not (item is Dictionary):
				continue
			if not item.has("pos") or not item.has("site") or not item.has("clock") or not item.has("char"):
				continue
			if not (item["pos"] is Array) or not (item["site"] is String) or not (item["char"] is String):
				continue
			var clean_atom := {
				"pos": (item["pos"] as Array).duplicate(),
				"site": String(item["site"]),
				"clock": int(item["clock"]),
				"char": String(item["char"]),
			}
			_atoms.append(clean_atom)
			_atom_index["%s:%d" % [clean_atom["site"], clean_atom["clock"]]] = true

	var remote_clock: int = int(state.get("clock", 0))
	if remote_clock >= _clock:
		_clock = remote_clock + 1


# ═════════════════════════════════════════════════════════════════════
#  Fractional Position Allocation
# ═════════════════════════════════════════════════════════════════════

func _alloc_position_between(before: Array, after: Array) -> Array:
	var result: Array[int] = []
	var depth := 0
	var max_depth := maxi(before.size(), after.size()) + 2

	while depth <= max_depth:
		var b: int = int(before[depth]) if depth < before.size() else 0
		var a: int = int(after[depth]) if depth < after.size() else BASE

		var gap := a - b
		if gap > 1:
			var step := mini(gap - 1, 10)
			result.append(b + 1 + (randi() % step))
			return result

		result.append(b)
		depth += 1

	result.append(1 + (randi() % mini(BASE - 1, 10)))
	return result


# ═════════════════════════════════════════════════════════════════════
#  Sorting & Comparison
# ═════════════════════════════════════════════════════════════════════

func _find_insert_index(new_atom: Dictionary) -> int:
	var lo := 0
	var hi := _atoms.size()

	while lo < hi:
		var mid := (lo + hi) / 2
		if _compare_atoms(_atoms[mid], new_atom) < 0:
			lo = mid + 1
		else:
			hi = mid
	return lo


func _compare_atoms(a: Dictionary, b: Dictionary) -> int:
	var cmp := _compare_positions(a["pos"], b["pos"])
	if cmp != 0:
		return cmp
	if a["site"] < b["site"]:
		return -1
	if a["site"] > b["site"]:
		return 1
	var ca: int = int(a["clock"])
	var cb: int = int(b["clock"])
	if ca < cb:
		return -1
	if ca > cb:
		return 1
	return 0


func _compare_positions(a: Array, b: Array) -> int:
	var len_a := a.size()
	var len_b := b.size()
	var min_len := mini(len_a, len_b)

	for i in range(min_len):
		var ai: int = int(a[i])
		var bi: int = int(b[i])
		if ai < bi:
			return -1
		if ai > bi:
			return 1

	if len_a < len_b:
		return -1
	if len_a > len_b:
		return 1
	return 0


func _atom_equals(a: Dictionary, b: Dictionary) -> bool:
	return a["site"] == b["site"] and int(a["clock"]) == int(b["clock"])
