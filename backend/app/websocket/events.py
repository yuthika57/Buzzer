"""Socket.io event name constants."""

# Client → Server
JOIN_ROOM = "join_room"
REJOIN_ROOM = "rejoin_room"
HOST_ADVANCE = "host_advance"
HOST_LOCK_QUESTION = "host_lock_question"
SUBMIT_ANSWER = "submit_answer"

# Server → Client (broadcast to all in room)
NEW_QUESTION = "new_question"
QUESTION_RESULTS = "question_results"
GAME_OVER = "game_over"
PLAYER_JOINED = "player_joined"
PLAYER_LEFT = "player_left"
HOST_DISCONNECTED = "host_disconnected"
GAME_ABANDONED = "game_abandoned"

# Server → specific client
ANSWER_RECEIVED = "answer_received"
SYNC_STATE = "sync_state"
ERROR = "error"

# Server → Host only
ANSWER_STATUS = "answer_status"
ANSWER_PHASE_ENDED = "answer_phase_ended"

# Server → all clients in room
QUESTION_LOCKED = "question_locked"
QUESTION_UNLOCKED = "question_unlocked"

# T7 map lifecycle, readiness and durable receipt protocol
GET_MAP_ANSWER_STATUS = "get_map_answer_status"
MAP_READINESS = "map_readiness"
GET_MAP_HOST_SYNC = "get_map_host_sync"
MAP_RETRY_PREPARATION = "map_retry_preparation"
MAP_PREPARE = "map_prepare"
MAP_PREPARING = "map_preparing"
MAP_PHASE = "map_phase"
MAP_COMMAND_RESULT = "map_command_result"
MAP_ANSWER_STATUS = "map_answer_status"
MAP_HOST_SYNC = "map_host_sync"
MAP_SKIPPED = "map_skipped"

# T8 uses the same connection/generation/readiness engine for all prepared types.
MEDIA_PREPARING = "media_preparing"
MEDIA_READINESS = "media_readiness"
GET_MEDIA_HOST_SYNC = "get_media_host_sync"
MEDIA_HOST_SYNC = "media_host_sync"
GET_MEDIA_SYNC = "get_media_sync"
MEDIA_SYNC = "media_sync"
MEDIA_COMMAND = "media_command"
MEDIA_COMMAND_RESULT = "media_command_result"
MEDIA_SKIPPED = "media_skipped"
MEDIA_RETRY_PREPARATION = "media_retry_preparation"
