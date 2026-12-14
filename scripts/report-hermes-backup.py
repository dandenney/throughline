"""Report the backup script's exit status without forwarding its private logs."""
from http.client import HTTPConnection, HTTPException
import json
from pathlib import Path
import re
import sys


def report(config_path, stamp, status):
    if not re.fullmatch(r"[0-9]{8}-[0-9]{6}", stamp):
        raise ValueError("Invalid backup timestamp")
    config = json.loads(Path(config_path).read_text())
    run_id = f"hermes-backup-{stamp}"
    success = int(status) == 0
    activity = {
        "routine": "hermes-daily-backup",
        "runId": run_id,
        "outcome": "success" if success else "failure",
        "summary": "Hermes daily backup completed and the archive is nonempty."
        if success else "Hermes daily backup failed. Check the Hermes job log.",
        "source": f"Hermes daily full backup · {run_id}.zip"
        if success else f"Hermes daily full backup · run {stamp}",
    }
    connection = HTTPConnection("127.0.0.1", config["port"], timeout=3)
    try:
        connection.request("POST", "/api/activity", json.dumps(activity), {
            "Authorization": "Bearer " + config["token"],
            "Content-Type": "application/json",
        })
        response = connection.getresponse()
        if response.status not in (200, 201):
            raise HTTPException(f"HTTP {response.status}")
    finally:
        connection.close()


if __name__ == "__main__":
    try:
        report(*sys.argv[1:])
    except (OSError, HTTPException, KeyError, ValueError, TypeError):
        sys.exit("Throughline could not record the Hermes backup outcome.")
