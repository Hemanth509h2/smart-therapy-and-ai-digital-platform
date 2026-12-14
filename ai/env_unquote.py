"""Strip one pair of matching quotes from every environment value: "abc" -> abc.

A .env file read by a dotenv loader drops these quotes, but hosting dashboards
and some env_file readers keep them, so a value pasted as "https://..." would
reach the code with the quotes and break (invalid URLs, rejected keys).
Imported first by server.py and gunicorn.conf.py, before any module reads
os.environ. Importing it again is harmless.
"""

import os


def unquote_env() -> None:
    for key, value in list(os.environ.items()):
        v = value.strip()
        if len(v) >= 2 and v[0] in "\"'" and v[-1] == v[0]:
            os.environ[key] = v[1:-1]


unquote_env()
