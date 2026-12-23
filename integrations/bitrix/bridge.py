"""Run one allowlisted CRM operation with the shared BitrixClient."""

import argparse
import json
import sys

from bitrix_transport import BitrixClient, BitrixError, load_webhook
from leads import (
    BitrixWriteUnconfirmed, create_lead, find_telegram_leads, get_lead, list_lead_stages, update_lead,
)


OPERATIONS = {
    "getLead": get_lead,
    "findTelegramLeads": find_telegram_leads,
    "createLead": create_lead,
    "updateLead": update_lead,
    "listLeadStages": list_lead_stages,
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--env-file")
    parser.add_argument("--check", action="store_true")
    args = parser.parse_args()
    if sys.version_info < (3, 9):
        print("Bitrix24 bridge requires Python 3.9+.", file=sys.stderr)
        return 1
    if args.check:
        print("Bitrix24 bridge ready.")
        return 0

    client = None
    operation_name = None
    try:
        request = json.load(sys.stdin)
        operation_name = request["operation"]
        operation = OPERATIONS[operation_name]
        client = BitrixClient(load_webhook(args.env_file))
        result = operation(client, **request["params"])
        response = {"ok": True, "result": client.sanitize(result)}
    except BitrixError as exc:
        message = str(exc)
        response = {"ok": False, "error": client.sanitize(message) if client is not None else message}
        if operation_name in ("createLead", "updateLead") and not isinstance(exc, BitrixWriteUnconfirmed):
            response["writeRejected"] = True
    except (KeyError, OSError, TypeError, ValueError):
        response = {"ok": False, "error": "Неожиданный формат запроса или ответа Bitrix24."}
    finally:
        if client is not None:
            client.wait_until_available()
    print(json.dumps(response, ensure_ascii=False, allow_nan=False))
    return 0 if response["ok"] else 1


if __name__ == "__main__":
    sys.exit(main())
