import logging

from waitress import serve

from . import create_app

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
serve(create_app(), host="0.0.0.0", port=8080, threads=8, channel_timeout=30)
