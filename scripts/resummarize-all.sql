UPDATE items SET status='pending', retry_count=0, error=NULL, ai_claim_id=NULL, ai_started_at=NULL, ai_retryable=1, ai_runs=MAX(ai_runs,1), ai_call_count=0, job_enqueued_at=NULL
WHERE status='done' AND NOT (quote_judged=1 AND quote_target_id IS NULL) AND COALESCE(error,'')!='quote_cycle';
