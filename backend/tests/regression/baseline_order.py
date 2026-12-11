
from copy import deepcopy


BASELINE_ORDER_PAYLOAD = {
    "customer": {
        "prefix": "Mr.",
        "first_name": "Alexbob",
        "middle_initial": "J",
        "last_name": "Morgan",
        "suffix": None,
        "phone": "2025550147",
        "email": "alex.morganbo@example.com",
    },
    "service_address": {
        "zip_code": "10001",
        "address_line_1": "350 5th Avenue",
        "unit_type": None,
        "unit_number": None,
        "city": "New York",
        "state": "NY",
        "dwelling_type": "APARTMENT",
        "ownership": "RENT",
        "moving_status": False,
    },
    "order": {
        "lead_id": "7874635372",
        "provider": "ProviderXX",
        "customer_type": "NEW",
        "service_category": "INTERNET",
        "internet_speed_mbps": 300,
        "pricing_term": "1_YEAR",
        "video_service": False,
        "phone_service": False,
        "now_tv": False,
        "equipment_type": "LEASED_GATEWAY",
    },
    "qualification": {
        "account_holder_name": "Alex Morgan",
        "speaking_to_account_holder": True,
        "existing_provider_customer": False,
        "ez_enroll": False,
        "autopay_paperless_discount": True,
        "autopay_paperless_disclosure_acknowledged": True,
        "mailing_same_as_service": True,
        "shipping_same_as_service": True,
        "account_disclosure_acknowledged": True,
    },
    "installation": {
        "installation_type": "STANDARD_SHIPPING",
        "preferred_date": None,
        "preferred_time": None,
        "installation_disclosure_acknowledged": True,
    },
    "disclosures": {
        "broadband_label_choice": "REQUESTED",
        "broadband_label_acknowledged": True,
    },
}


def get_baseline_order() -> dict:
    """Return an independent copy for each regression scenario."""
    return deepcopy(BASELINE_ORDER_PAYLOAD)
