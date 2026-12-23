import json
import unittest
from unittest.mock import Mock, call

from bitrix_transport import BitrixClient, BitrixError
from leads import BitrixWriteUnconfirmed, create_lead, find_telegram_leads, get_lead, list_lead_stages, update_lead


TELEGRAM = {"botId": 987654321, "userId": "4503599627370495"}
IDENTITY = {"originatorId": "telegram-bot-987654321", "originId": "4503599627370495"}
LEAD = {"id": 99, "title": "Запрос", "stageId": "INBOUND", **IDENTITY}
DIRECTORY = [
    {"STATUS_ID": "CLOSED", "NAME": "Закрыт", "SORT": "1", "SEMANTICS": "F"},
    {"STATUS_ID": "INBOUND", "NAME": "Входящий", "SORT": "10", "SEMANTICS": None},
]


class LeadTests(unittest.TestCase):
    def test_telegram_search_paginates_using_exact_pair(self):
        first = {"result": {"items": [LEAD]}, "next": 50}
        second = {"result": {"items": [{**LEAD, "id": 98}]}}
        requests = []

        def open_request(request, timeout):
            requests.append(json.loads(request.data))
            return mock_response(first if len(requests) == 1 else second)

        ticks = iter(range(20))
        client = BitrixClient("https://training.example.test/rest/1/fake-token/",
                              opener=Mock(open=open_request), clock=lambda: next(ticks))
        leads = find_telegram_leads(client, TELEGRAM)
        self.assertEqual([lead["id"] for lead in leads], ["99", "98"])
        self.assertEqual(requests[0]["filter"], {f"={key}": value for key, value in IDENTITY.items()})
        self.assertEqual(requests[1], {**requests[0], "start": 50})

    def test_telegram_search_rejects_mismatched_bot_namespace(self):
        client = Mock()
        client.call_all_pages.return_value = {"result": {"items": [{**LEAD, "originatorId": "other"}]}}
        with self.assertRaisesRegex(BitrixError, "внешним ID"):
            find_telegram_leads(client, TELEGRAM)

    def test_create_uses_first_working_stage_and_rereads_written_fields(self):
        client = Mock()
        client.call_all_pages.return_value = {"result": DIRECTORY}
        client.call.side_effect = [{"result": 1}, {"result": {"item": {"id": 99}}}, {"result": {"item": LEAD}}]

        self.assertEqual(create_lead(client, TELEGRAM, {"title": "Запрос"})["id"], "99")
        self.assertEqual(client.call.call_args_list, [
            call("crm.settings.mode.get"),
            call("crm.item.add", {"entityTypeId": 1, "fields": {
                "title": "Запрос", "stageId": "INBOUND", **IDENTITY,
            }}),
            call("crm.item.get", {"entityTypeId": 1, "id": 99}),
        ])

    def test_nonclassic_crm_blocks_both_writes(self):
        client = Mock()
        for operation, args in [(create_lead, (TELEGRAM, {"title": "Запрос"})),
                                (update_lead, (99, {"title": "Запрос"}))]:
            with self.subTest(operation=operation.__name__):
                client.reset_mock()
                client.call.return_value = {"result": 2}
                with self.assertRaisesRegex(BitrixError, "классический"):
                    operation(client, *args)
                client.call.assert_called_once_with("crm.settings.mode.get")
                client.call_all_pages.assert_not_called()

    def test_creates_phone_and_source_marker_via_standard_fields(self):
        client = Mock()
        client.call_all_pages.return_value = {"result": DIRECTORY}
        phone = {"typeId": "PHONE", "valueType": "MOBILE", "value": "+79991234567"}
        source = "Telegram · update 420"
        lead = {**LEAD, "fm": [{**phone, "value": "+7 (999) 123-45-67"}], "sourceDescription": source}
        client.call.side_effect = [{"result": 1}, {"result": {"item": {"id": 99}}}, {"result": {"item": lead}}]

        result = create_lead(client, TELEGRAM, {"title": "Запрос", "phone": "+79991234567", "sourceDescription": source})
        self.assertEqual(result["phones"], ["+79991234567"])
        self.assertEqual(result["sourceDescription"], source)
        self.assertEqual(client.call.call_args_list[1], call("crm.item.add", {"entityTypeId": 1, "fields": {
            "title": "Запрос", **IDENTITY, "stageId": "INBOUND", "fm": [phone], "sourceDescription": source,
        }}))

    def test_phone_update_does_not_add_a_normalized_duplicate_or_touch_other_multifields(self):
        client = Mock()
        existing = {**LEAD, "fm": [{"id": 15, "typeId": "PHONE", "valueType": "MOBILE",
                                   "value": "+7 999 123 45 67"},
                                  {"id": 16, "typeId": "EMAIL", "valueType": "WORK",
                                   "value": "someone@example.test"}]}
        client.call.side_effect = [{"result": 1}, {"result": {"item": existing}}]
        self.assertEqual(update_lead(client, 99, {"phone": "+79991234567"})["phones"], ["+79991234567"])
        self.assertEqual(client.call.call_args_list, [
            call("crm.settings.mode.get"), call("crm.item.get", {"entityTypeId": 1, "id": 99}),
        ])

        client.reset_mock()
        additional = {"typeId": "PHONE", "valueType": "MOBILE", "value": "89990000000"}
        updated = {**LEAD, "fm": [*existing["fm"], additional]}
        client.call.side_effect = [
            {"result": 1}, {"result": {"item": existing}}, {"result": {"item": {"id": 99}}},
            {"result": {"item": updated}},
        ]
        result = update_lead(client, 99, {"phone": "8 (999) 000-00-00"})
        self.assertEqual(result["phones"], ["+79991234567", "89990000000"])
        self.assertEqual(client.call.call_args_list[2], call("crm.item.update", {
            "entityTypeId": 1, "id": 99, "fields": {"fm": {"n0": additional}},
        }))

    def test_working_update_checks_both_current_and_target_stage(self):
        client = Mock()
        client.call_all_pages.return_value = {"result": DIRECTORY}
        for current, requested in [("CLOSED", "INBOUND"), ("INBOUND", "CLOSED")]:
            with self.subTest(current=current, requested=requested):
                client.reset_mock()
                client.call.side_effect = [{"result": 1}, {"result": {"item": {**LEAD, "stageId": current}}}]
                with self.assertRaisesRegex(BitrixError, "рабочая стадия") as error:
                    update_lead(client, 99, {"stageId": requested}, working_only=True)
                self.assertNotIsInstance(error.exception, BitrixWriteUnconfirmed)
                self.assertEqual([entry.args[0] for entry in client.call.call_args_list], [
                    "crm.settings.mode.get", "crm.item.get",
                ])

    def test_update_validates_stage_and_does_not_retry_unconfirmed_write(self):
        client = Mock()
        client.call.return_value = {"result": 1}
        client.call_all_pages.return_value = {"result": DIRECTORY}
        with self.assertRaisesRegex(BitrixError, "отсутствует в справочнике"):
            update_lead(client, 99, {"stageId": "UNKNOWN"})
        client.call.assert_called_once_with("crm.settings.mode.get")

        client.reset_mock()
        client.call.side_effect = [{"result": 1}, BitrixError("Таймаут.")]
        with self.assertRaisesRegex(BitrixWriteUnconfirmed, "проверьте лид"):
            update_lead(client, 99, {"stageId": "INBOUND"})
        self.assertEqual(client.call.call_args_list, [
            call("crm.settings.mode.get"),
            call("crm.item.update", {"entityTypeId": 1, "id": 99, "fields": {"stageId": "INBOUND"}}),
        ])

    def test_update_fails_if_reread_field_does_not_match(self):
        client = Mock()
        client.call.side_effect = [{"result": "1"}, {"result": {"item": LEAD}}, {"result": {"item": LEAD}}]
        with self.assertRaisesRegex(BitrixError, "поля отличаются"):
            update_lead(client, 99, {"title": "Изменённый запрос"})
        self.assertEqual(client.call.call_args_list[-1], call("crm.item.get", {"entityTypeId": 1, "id": 99}))

    def test_get_and_stage_directory_return_real_values(self):
        client = Mock()
        client.call.return_value = {"result": {"item": LEAD}}
        client.call_all_pages.return_value = {"result": list(reversed(DIRECTORY))}
        self.assertEqual(get_lead(client, 99)["stageId"], "INBOUND")
        self.assertEqual(list_lead_stages(client), [
            {"id": "CLOSED", "name": "Закрыт", "sort": 1, "semantics": "F"},
            {"id": "INBOUND", "name": "Входящий", "sort": 10, "semantics": "P"},
        ])


def mock_response(payload):
    response = Mock(read=Mock(return_value=json.dumps(payload).encode("utf-8")))
    context = Mock()
    context.__enter__ = Mock(return_value=response)
    context.__exit__ = Mock(return_value=False)
    return context
