import logging
import os
import re
from logging.handlers import RotatingFileHandler
from pathlib import Path


class RoutinePollingFilter(logging.Filter):
    _routine = re.compile(r'"(?:GET|HEAD) /api/orders/[^ ]+/(?:status|preview)(?:\?[^ ]*)? HTTP/[^ ]+" (?:2\d\d|304)')

    def filter(self, record: logging.LogRecord) -> bool:
        message = record.getMessage()
        return not bool(self._routine.search(message))


class SensitiveRedactionFilter(logging.Filter):
    _patterns = (
        (re.compile(r'(?i)(password|secret|token|authorization)\s*[:=]\s*[^\s,;]+'), r'\1=[REDACTED]'),
        (re.compile(r'\b\d{3}-\d{2}-\d{4}\b'), '[REDACTED-SSN]'),
        (re.compile(r'\b(?:\d[ -]*?){13,19}\b'), '[REDACTED-CARD]'),
    )

    def filter(self, record: logging.LogRecord) -> bool:
        message = record.getMessage()
        for pattern, replacement in self._patterns:
            message = pattern.sub(replacement, message)
        record.msg = message
        record.args = ()
        return True


class UtcFormatter(logging.Formatter):
    converter = __import__('time').gmtime


def configure_logging() -> None:
    log_dir = Path(__file__).resolve().parents[1] / 'logs'
    log_dir.mkdir(parents=True, exist_ok=True)
    max_bytes = int(os.getenv('AUTOMATION_LOG_MAX_BYTES', str(5 * 1024 * 1024)))
    backups = int(os.getenv('AUTOMATION_LOG_BACKUPS', '5'))
    formatter = UtcFormatter('%(asctime)sZ %(levelname)s order=%(order_id)s stage=%(stage)s %(message)s')

    class ContextFilter(logging.Filter):
        def filter(self, record):
            if not hasattr(record, 'order_id'):
                record.order_id = '-'
            if not hasattr(record, 'stage'):
                record.stage = '-'
            return True

    handler = RotatingFileHandler(
        log_dir / 'automation.log', maxBytes=max_bytes, backupCount=backups, encoding='utf-8'
    )
    handler.setFormatter(formatter)
    handler.addFilter(ContextFilter())
    handler.addFilter(SensitiveRedactionFilter())

    root = logging.getLogger()
    if not any(isinstance(item, RotatingFileHandler) and item.baseFilename == str((log_dir / 'automation.log').resolve()) for item in root.handlers):
        root.setLevel(logging.INFO)
        root.addHandler(handler)

    access = logging.getLogger('uvicorn.access')
    if not any(isinstance(item, RoutinePollingFilter) for item in access.filters):
        access.addFilter(RoutinePollingFilter())
