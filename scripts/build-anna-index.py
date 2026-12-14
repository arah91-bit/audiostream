"""Build an offline index from local P1ayer-1/annas-archive-index Parquet shards."""
import argparse
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import unicodedata

import duckdb


def title_key(title):
    # Keep in sync with normalizeKey in server/src/services/grouping.ts.
    text = unicodedata.normalize("NFKD", title.lower())
    text = re.sub(r"([a-z])[\u0300-\u036f]+", r"\1", text)
    return "".join(c for c in unicodedata.normalize("NFC", text)
                   if unicodedata.category(c)[0] in "LNM")


def build(path, shards):
    source = duckdb.connect(config={"threads": 2, "memory_limit": "512MB"})
    with tempfile.TemporaryDirectory(dir=path.parent) as temp:
        staging = Path(temp) / "index.db"
        db = sqlite3.connect(staging)
        try:
            db.executescript("""
                PRAGMA journal_mode=OFF;
                PRAGMA synchronous=OFF;
                CREATE TABLE books (title_key TEXT, title TEXT, author TEXT, language TEXT,
                                    volume TEXT, edition TEXT, format TEXT, md5 TEXT);
            """)
            for shard in shards:
                rows = source.execute("""
                    SELECT trim(title), trim(author), trim(language), trim(volume), trim(edition),
                           lower(extension), lower(coalesce(nullif(md5,''), md5_reported)) AS digest
                    FROM read_parquet(?)
                    WHERE unavailable = 0 AND lower(extension) IN ('epub', 'pdf')
                      AND length(trim(title)) BETWEEN 1 AND 1024
                      AND length(trim(author)) BETWEEN 1 AND 1024
                      AND regexp_full_match(digest, '[a-f0-9]{32}')
                      AND coalesce(filesize, filesize_reported, 0) <= 67108864
                """, [str(shard)])
                while batch := rows.fetchmany(10000):
                    db.executemany("INSERT INTO books VALUES(?,?,?,?,?,?,?,?)",
                                   ((title_key(row[0]), *row) for row in batch))
                db.commit()
                print(shard.name, db.total_changes, flush=True)
            if not db.total_changes:
                raise ValueError("Empty index")
            db.execute("CREATE INDEX by_title ON books(title_key)")
        finally:
            db.close()
        os.replace(staging, path)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("shards", type=Path, nargs="+")
    args = parser.parse_args()
    build(args.output, args.shards)
