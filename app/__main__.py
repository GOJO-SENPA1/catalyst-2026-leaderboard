"""Start the server and (unless RUN_WORKER=0) the background worker thread."""
import os
import threading

from . import config
from . import db
from . import worker
from .views import create_app


def main():
    cfg = config.load_config()
    conn = db.connect()
    db.init_db(conn)
    conn.close()

    if os.environ.get("RUN_WORKER", "1") != "0":
        from .github import GitHub

        def factory(c):
            return GitHub(conn=c) if config.TOKEN else None

        t = threading.Thread(target=worker.loop, args=(cfg,), kwargs={"gh_factory": factory},
                             daemon=True, name="catalyst-worker")
        t.start()

    app = create_app(cfg)
    host = os.environ.get("HOST", "0.0.0.0")
    port = int(os.environ.get("PORT", "8080"))
    app.run(host=host, port=port, threaded=True, debug=False, use_reloader=False)


if __name__ == "__main__":
    main()
