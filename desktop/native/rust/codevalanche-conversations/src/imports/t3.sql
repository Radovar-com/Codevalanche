-- T3 v2, ProjectionStore. The selected model/instance name alone cannot
-- establish provenance. Keep only a single, consistent driver per thread.
WITH eligible AS MATERIALIZED (
 SELECT t.thread_id, t.title, t.created_at, t.updated_at,
        p.provider_thread_id, p.driver
 FROM orchestration_v2_projection_threads AS t
 JOIN orchestration_v2_projection_provider_threads AS p
   ON p.provider_thread_id=t.active_provider_thread_id AND p.thread_id=t.thread_id
  AND p.provider_instance_id=t.provider_instance_id
 WHERE t.deleted_at IS NULL AND t.archived_at IS NULL
   AND json_extract(t.payload_json,'$.id')=t.thread_id
   AND json_extract(t.payload_json,'$.createdBy')='user'
   AND json_extract(t.payload_json,'$.creationSource') IN ('web','mobile')
   AND json_extract(t.payload_json,'$.lineage.rootThreadId')=t.thread_id
   AND json_type(t.payload_json,'$.lineage.parentThreadId')='null'
   AND json_type(t.payload_json,'$.lineage.relationshipToParent')='null'
   AND json_type(t.payload_json,'$.forkedFrom')='null'
   AND coalesce(json_extract(t.payload_json,'$.lineage.sideChat'),0)=0
   AND coalesce(json_extract(t.payload_json,'$.lineage.workflowStep'),0)=0
   AND json_type(t.payload_json,'$.linkOrigin') IS NULL
   AND json_type(t.payload_json,'$.delegatedFrom') IS NULL
   AND json_type(t.payload_json,'$.workflowRun') IS NULL
   AND (json_type(t.payload_json,'$.historyOrigin') IS NULL
        OR json_extract(t.payload_json,'$.historyOrigin')='native')
   AND p.driver IN ('grok','kiro','opencode','pi','muse','antigravity')
   AND p.provider_instance_id<>'' AND p.provider_thread_id<>''
   AND p.owner_node_id IS NULL
   AND p.status IN ('idle','closed','not_loaded')
   AND json_extract(p.payload_json,'$.driver')=p.driver
   AND json_extract(p.payload_json,'$.id')=p.provider_thread_id
   AND json_extract(p.payload_json,'$.appThreadId')=t.thread_id
   AND json_type(p.payload_json,'$.forkedFrom')='null'
   AND json_array_length(p.payload_json,'$.handoffIds')=0
   AND json_type(p.payload_json,'$.handoffIds')='array'
   AND (json_type(p.payload_json,'$.nativeThreadRef')='null'
        OR json_extract(p.payload_json,'$.nativeThreadRef.driver')=p.driver)
   AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_provider_threads other
        WHERE other.thread_id=t.thread_id AND other.provider_thread_id<>p.provider_thread_id)
   AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_runs r
        WHERE r.thread_id=t.thread_id AND (r.status IS NOT 'completed'
          OR r.provider_thread_id IS NOT p.provider_thread_id
          OR r.provider_instance_id IS NOT p.provider_instance_id
          OR json_type(r.payload_json,'$.contextHandoffId') IS NOT 'null'))
   AND NOT EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts a
        WHERE a.thread_id=t.thread_id AND (a.status IS NOT 'completed'
          OR a.provider_thread_id IS NOT p.provider_thread_id
          OR a.provider_instance_id IS NOT p.provider_instance_id))
)
-- Only completed, visible timeline items linked to their actual messages.
-- No text from events, tools, attachments or inherited projections.
SELECT t.thread_id,t.title,t.created_at,t.updated_at,t.driver,
       m.message_id,m.created_at,m.role,json_extract(m.payload_json,'$.text')
FROM eligible t
JOIN orchestration_v2_projection_turn_items i ON i.thread_id=t.thread_id
JOIN orchestration_v2_projection_runs r ON r.thread_id=t.thread_id AND r.run_id=i.run_id
JOIN orchestration_v2_projection_messages m ON m.thread_id=t.thread_id
 AND m.run_id=r.run_id AND m.message_id=json_extract(i.payload_json,'$.messageId')
WHERE i.status='completed' AND i.type IN ('user_message','assistant_message')
 AND EXISTS (SELECT 1 FROM orchestration_v2_projection_run_attempts a
             WHERE a.thread_id=t.thread_id AND a.run_id=r.run_id)
 AND (json_extract(i.payload_json,'$.nativeItemRef') IS NULL
      OR json_extract(i.payload_json,'$.nativeItemRef.driver')=t.driver)
 AND (i.provider_thread_id=t.provider_thread_id OR (i.type='user_message' AND i.provider_thread_id IS NULL))
 AND m.streaming=0 AND json_extract(m.payload_json,'$.streaming')=0
 AND json_extract(m.payload_json,'$.id')=m.message_id
 AND json_extract(m.payload_json,'$.threadId')=t.thread_id
 AND json_extract(m.payload_json,'$.runId')=r.run_id
 AND json_extract(m.payload_json,'$.role')=m.role AND i.type=m.role||'_message'
 AND ((m.role='user' AND json_extract(m.payload_json,'$.createdBy')='user'
       AND json_extract(m.payload_json,'$.creationSource') IN ('web','mobile'))
   OR (m.role='assistant' AND json_extract(m.payload_json,'$.createdBy')='agent'
       AND json_extract(m.payload_json,'$.creationSource')='provider'))
 AND json_type(m.payload_json,'$.notification') IS NULL
 AND json_type(m.payload_json,'$.scheduledTaskId') IS NULL
 AND json_type(m.payload_json,'$.senderThreadId') IS NULL
 AND json_type(m.payload_json,'$.linkedSender') IS NULL
 AND json_type(m.payload_json,'$.idleCompaction') IS NULL
 AND json_type(m.payload_json,'$.delegatedCompletion') IS NULL
 AND coalesce(json_extract(m.payload_json,'$.workflowScript'),0)=0
 AND json_type(m.payload_json,'$.text')='text'
ORDER BY t.thread_id,i.ordinal,i.turn_item_id
