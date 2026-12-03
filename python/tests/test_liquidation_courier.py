"""Courier reward: must agree with the provider's own calculator.

The same cases are checked against the JS copy in tests/freight-utils.test.js.
"""
import os
import sys

import pytest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..'))

import liquidation

EXPORT = {'from': 'P-ZMZV', 'to': 'Jita', 'base': 0, 'per_m3': 750,
          'collateral_pct': 1, 'max_volume': 125_000}


@pytest.mark.parametrize('volume, collateral, reward', [
    (12_345, 1_234_567_890, 22_000_000),
    (10_000, 1_460_000_000, 23_000_000),
    (10_000, 1_450_000_000, 22_000_000),
    (1, 1, 1_000_000),
    (0, 0, 0),
])
def test_matches_the_calculator(volume, collateral, reward):
    assert liquidation.courier_cost(collateral, volume, EXPORT)['cost'] == reward


def test_base_price_is_included():
    route = {**EXPORT, 'base': 9_728_000, 'per_m3': 0}
    assert liquidation.courier_cost(100_000_000, 1_000, route)['cost'] == 11_000_000


def test_flags_a_shipment_over_the_route_volume():
    assert liquidation.courier_cost(0, 125_000, EXPORT)['over_volume'] is False
    assert liquidation.courier_cost(0, 125_001, EXPORT)['over_volume'] is True
