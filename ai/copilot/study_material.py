"""Search the therapist's own study material (document_chunks) for the copilot.

Rows are added by scripts/study_material.py, one per ~400-word chunk of an
uploaded PDF, keyed by the therapist's Firebase uid and embedded with
rag.EMBEDDING_MODEL. Never raises: no database, no NVIDIA key, no material, or
any failure all mean "no study material", and the analysis goes on without it.
"""

import asyncio
import logging
import os
import threading

import rag

log = logging.getLogger("copilot")

TOP_K = 3
MIN_SIMILARITY = 0.25

_SEARCH = """
    SELECT chunk_text, file_name, chunk_index, 1 - (embedding <=> %(v)s::vector) AS similarity
    FROM document_chunks
    WHERE therapist_id = %(tid)s AND 1 - (embedding <=> %(v)s::vector) > %(min)s
    ORDER BY embedding <=> %(v)s::vector
    LIMIT %(k)s"""


# One long-lived connection to the HIPAA database, shared by every insight in
# this process, instead of two new connections (TLS + auth to Neon) per
# insight. psycopg_pool isn't installed, so this is a pool of one: a lock
# serialises its use (the two queries take milliseconds) and a connection the
# server closed (Neon drops idle ones) is replaced once, transparently.
# Autocommit, so the read-only queries never leave a transaction open.
_conn = None
_conn_url = None
_conn_lock = threading.Lock()


def _connection(env):
    global _conn, _conn_url
    url = env.get(rag.HIPAA_DB)
    if _conn is not None and (_conn.closed or _conn.broken or _conn_url != url):
        _close()
    if _conn is None:
        conn = rag.connect(rag.HIPAA_DB, env)
        conn.autocommit = True
        _conn, _conn_url = conn, url
    return _conn


def _close():
    global _conn, _conn_url
    conn, _conn, _conn_url = _conn, None, None
    if conn is not None:
        try:
            conn.close()
        except Exception:
            pass


def _run(sql, params, env):
    """Runs one read query on the shared connection; returns all rows. Retries
    once on a fresh connection when the old one turns out to be dead."""
    import psycopg

    with _conn_lock:
        for attempt in (1, 2):
            conn = _connection(env)
            try:
                return conn.execute(sql, params).fetchall()
            except psycopg.OperationalError:
                _close()
                if attempt == 2:
                    raise


def _has_material(therapist_uid, env):
    return _run("SELECT EXISTS (SELECT 1 FROM document_chunks WHERE therapist_id = %s)",
                (therapist_uid,), env)[0][0]


def _query(embedding, therapist_uid, env):
    return _run(_SEARCH, {"v": rag.vector_literal(embedding), "tid": therapist_uid,
                          "min": MIN_SIMILARITY, "k": TOP_K}, env)


async def search(therapist_uid, query_text, env=os.environ):
    """[{text, fileName, chunkIndex, similarity}], best match first."""
    if not (rag.is_configured(rag.HIPAA_DB, env) and rag.can_embed(env) and therapist_uid and query_text.strip()):
        return []
    try:
        # Most therapists have none: skip the embedding call then.
        if not await asyncio.to_thread(_has_material, therapist_uid, env):
            return []
        [embedding] = await asyncio.to_thread(rag.embed, [query_text], "query", env)
        rows = await asyncio.to_thread(_query, embedding, therapist_uid, env)
    except Exception as e:
        log.warning("[copilot] study material search failed: %s", type(e).__name__)
        return []
    return [{"text": text, "fileName": name, "chunkIndex": int(index), "similarity": float(similarity)}
            for text, name, index, similarity in rows]
