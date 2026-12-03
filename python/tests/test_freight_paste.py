"""Freight tab's inventory paste: prices come back with the fees the maths needs."""
import os
import sys

from fastapi.testclient import TestClient

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import janice
import server

client = TestClient(server.app)


def test_prices_the_paste_and_reports_unknown_lines(monkeypatch):
    raw = {
        'failures': 'Not A Real Thing\t3',
        'items': [{
            'amount': 12,
            'itemType': {'eid': 2048, 'name': 'Damage Control II', 'packagedVolume': 5},
            'immediatePrices': {'buyPrice': 347_900, 'sellPrice': 371_900},
        }],
    }
    monkeypatch.setattr(janice, 'create_appraisal_from_text', lambda *a, **k: {'raw': raw})
    monkeypatch.setattr(server, 'load_config', lambda: {
        'liquidation_buyback_fraction': 0.9,
        'liquidation_sales_tax_pct': 3.37,
        'liquidation_broker_fee_pct': 3.0,
    })
    body = client.post('/api/freight/paste', json={'paste_text': 'Damage Control II\t12'}).json()
    assert body['items'] == [{
        'type_id': 2048, 'name': 'Damage Control II', 'quantity': 12,
        'unit_volume_m3': 5.0, 'sell_unit': 371_900.0, 'buy_unit': 347_900.0,
    }]
    assert body['failures'] == ['Not A Real Thing\t3']
    assert (body['paid_pct'], body['tax_pct'], body['broker_pct']) == (90.0, 3.37, 3.0)


def test_empty_paste_is_rejected():
    assert client.post('/api/freight/paste', json={'paste_text': '  '}).status_code == 400
