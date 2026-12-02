ALTER TABLE completion_decisions ADD COLUMN implementation_hold TEXT;
ALTER TABLE pod_finalizations ADD COLUMN observed_question_id TEXT;
ALTER TABLE pod_finalizations ADD COLUMN question_activity_at TEXT;

-- Archive code copies each table positionally and the retained views union it.
ALTER TABLE task_history_completion_decisions ADD COLUMN implementation_hold TEXT;
ALTER TABLE task_history_pod_finalizations ADD COLUMN observed_question_id TEXT;
ALTER TABLE task_history_pod_finalizations ADD COLUMN question_activity_at TEXT;
