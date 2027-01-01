-- Run only in a disposable ParadeDB database. No application tables are used.
\set ON_ERROR_STOP on
BEGIN;
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_search;
CREATE SCHEMA weknora_retrieval_check;
SET LOCAL search_path = weknora_retrieval_check, public;
CREATE TABLE embeddings (
  id bigint PRIMARY KEY, knowledge_base_id varchar, content text,
  knowledge_id varchar, chunk_id varchar, source_id varchar, source_type int,
  is_enabled boolean, embedding vector(3)
);
INSERT INTO embeddings VALUES
 (1,'a','值班人员执行巡检','d','c','c',0,true,'[1,0,0]'),
 (2,'a','巡检','d','c','c-q',0,true,'[1,0,0]'),
 (3,'b','巡检','d2','f','f',0,true,'[1,0,0]'),
 (4,'a','巡检','d3','z','z',0,false,'[1,0,0]'),
 (5,'a','巡检','d','x','x',0,null,'[0,1,0]'),
 (6,'a','回退签收','d','s','s',0,true,'[0,0,1]');
CREATE INDEX embeddings_search_idx ON embeddings USING bm25
 (id, knowledge_base_id, content, knowledge_id, chunk_id)
 WITH (key_field='id', text_fields='{"content":{"tokenizer":{"type":"chinese_lindera"}}}');
DO $$
DECLARE hits bigint[];
BEGIN
  SELECT array_agg(id ORDER BY id) INTO hits FROM (
    SELECT id, pdb.score(id) AS score FROM embeddings
    WHERE knowledge_base_id = 'a' AND content ||| '巡检'
      AND (is_enabled IS NULL OR is_enabled = true)
      AND (knowledge_base_id IN ('a') AND source_type = 0 AND chunk_id <> ''
           AND source_id <> chunk_id AND substr(source_id,1,length(chunk_id)+1) = chunk_id || '-') IS FALSE
    ORDER BY score DESC LIMIT 10
  ) matched WHERE score > 0;
  IF hits IS DISTINCT FROM ARRAY[1,5]::bigint[] THEN RAISE EXCEPTION 'BM25 returned %', hits; END IF;
  SELECT array_agg(id) INTO hits FROM (
    SELECT id FROM embeddings
    WHERE knowledge_base_id = 'a' AND (is_enabled IS NULL OR is_enabled = true)
      AND NOT (knowledge_base_id IN ('a') AND source_type = 0 AND chunk_id <> ''
           AND source_id <> chunk_id AND substr(source_id,1,length(chunk_id)+1) = chunk_id || '-')
    ORDER BY embedding <=> '[0,0,1]' LIMIT 1
  ) matched;
  IF hits IS DISTINCT FROM ARRAY[6]::bigint[] THEN RAISE EXCEPTION 'Vector returned %', hits; END IF;
END $$;
ROLLBACK;
