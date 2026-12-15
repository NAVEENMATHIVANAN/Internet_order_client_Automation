
import threading
from datetime import datetime, timezone
from typing import Any

class AutomationCancelled(RuntimeError):
    """Raised at a safe browser checkpoint after an operator stop."""

class AddressSelectionSession:
    def __init__(self):
        self.condition = threading.Condition()

        self.suggestions: list[dict[str, str]] = []
        self.providers: list[str] = []

        self.selected_suggestion_id: str | None = None
        self.selected_provider: str | None = None
        self.acknowledgement_confirmed: bool | None = None

        self.decision: dict[str, Any] | None = None
        self.selected_decision: str | None = None
        self.decision_submitted = False

        self.selected_decision_input_values: dict[str, str] | None = None

        self.pending_type: str | None = None
        self.published = False
        self.completed = False
        self.result: dict[str, Any] | None = None
        self.paused = False
        self.pause_requested = False
        self.stopped = False
        self.state_callback = None
        self.preview_available = False
        self.preview_protected = False
        self.execution_started_at = datetime.now(timezone.utc)
        self.execution_finished_at = None

    def set_state_callback(self, callback):
        with self.condition:
            self.state_callback = callback

    def _state(self, value):
        callback = self.state_callback
        if callable(callback):
            callback(value)

    def pause(self):
        with self.condition:
            if self.completed or self.stopped:
                raise ValueError("Automation session is no longer active.")
            if self.paused or self.pause_requested:
                raise ValueError("Automation is already pausing or paused.")
            self.pause_requested = True
            self.condition.notify_all()
        self._state("PAUSING")

    def resume(self):
        with self.condition:
            if self.completed or self.stopped:
                raise ValueError("Automation session is no longer active.")
            if not self.paused and not self.pause_requested:
                raise ValueError("Automation is not paused.")
            self.paused = False
            self.pause_requested = False
            self.condition.notify_all()
        self._state("RUNNING")

    def stop(self):
        with self.condition:
            if self.completed:
                raise ValueError("Automation session is already complete.")
            self.stopped = True
            self.paused = False
            self.pause_requested = False
            self.condition.notify_all()
        self._state("STOPPING")

    def wait_if_paused(self):
        with self.condition:
            if self.stopped:
                raise AutomationCancelled("Automation stopped by operator.")
            if self.pause_requested and not self.paused:
                self.paused = True
                self._state("PAUSED")
            self.condition.wait_for(lambda: not self.paused or self.stopped)
            if self.stopped:
                raise AutomationCancelled("Automation stopped by operator.")

    def publish_decision_and_wait(self, decision, timeout=600):
        """
        Publish a general decision to the API caller and pause
        the current automation worker until the caller responds.
        """
        self.selected_decision_input_values = None
        with self.condition:
            if self.completed:
                raise RuntimeError(
                    "Automation has already completed."
                )

            if self.published:
                raise RuntimeError(
                    "Another selection or decision is already pending."
                )

            options = decision.get("available_options", [])

            if not options:
                raise ValueError(
                    "A decision must contain at least one available option."
                )

            self.decision = decision
            self.selected_decision = None
            self.decision_submitted = False
            self.pending_type = "DECISION"
            self.published = True

            self.condition.notify_all()

            ready = self.condition.wait_for(
                lambda: self.decision_submitted or self.completed,
                timeout=timeout,
            )

            if not ready:
                self.published = False
                self.pending_type = None
                raise TimeoutError(
                    "Customer decision timed out."
                )

            if self.completed:
                raise RuntimeError(
                    "Automation ended before the decision was received."
                )

            selected = self.selected_decision

            self.decision = None
            self.selected_decision = None
            self.decision_submitted = False
            self.published = False
            self.pending_type = None

            return selected

    
    def take_selected_decision_input_values(self) -> dict[str, str]:
        with self.condition:
            values = self.selected_decision_input_values or {}
            self.selected_decision_input_values = None
            return values


    
    def choose_decision(
        self,
        option_id: str,
        input_values: dict[str, str] | None = None,
    ):
        with self.condition:
            if (
                self.pending_type != "DECISION"
                or self.decision is None
                or self.decision_submitted
            ):
                raise ValueError("No pending decision is available.")

            valid_option_ids = {
                option["option_id"]
                for option in self.decision.get("available_options", [])
            }

            if option_id not in valid_option_ids:
                raise ValueError("Invalid decision option.")

            if input_values is not None:
                if not isinstance(input_values, dict):
                    raise ValueError("Invalid decision input values.")

                if not all(
                    isinstance(key, str) and isinstance(value, str)
                    for key, value in input_values.items()
                ):
                    raise ValueError("Decision input values must be strings.")

            self.selected_decision = option_id
            self.selected_decision_input_values = input_values or {}
            self.decision_submitted = True

            self.condition.notify_all()


    def get_pending_decision(self):
        """
        Return the currently published decision, if one exists.
        """
        with self.condition:
            if self.pending_type != "DECISION" or not self.published:
                return None

            return self.decision

    def _wait_for_decision(self, timeout: int) -> None:
        ready = self.condition.wait_for(
            lambda: self.completed or not self.published,
            timeout=timeout,
        )
        if not ready:
            raise TimeoutError(
                f"{self.pending_type or 'Customer confirmation'} timed out."
            )
        if self.completed:
            raise RuntimeError(
                "Automation ended before the requested confirmation."
            )

    def publish_and_wait(self, suggestions, timeout=600):
        with self.condition:
            self.suggestions = suggestions
            self.providers = []
            self.pending_type = "ADDRESS"
            self.published = True
            self.condition.notify_all()

            ready = self.condition.wait_for(
                lambda: self.selected_suggestion_id is not None
                or self.completed,
                timeout=timeout,
            )
            if not ready:
                raise TimeoutError("Address selection timed out.")
            if self.completed:
                raise RuntimeError(
                    "Automation ended before address selection."
                )

            selected = self.selected_suggestion_id
            self.selected_suggestion_id = None
            self.published = False
            self.pending_type = None
            return selected

    def publish_providers_and_wait(self, providers, timeout=600):
        with self.condition:
            self.providers = providers
            self.suggestions = []
            self.pending_type = "PROVIDER"
            self.published = True
            self.condition.notify_all()

            ready = self.condition.wait_for(
                lambda: self.selected_provider is not None
                or self.completed,
                timeout=timeout,
            )
            if not ready:
                raise TimeoutError("Provider selection timed out.")
            if self.completed:
                raise RuntimeError(
                    "Automation ended before provider selection."
                )

            selected = self.selected_provider
            self.selected_provider = None
            self.published = False
            self.pending_type = None
            return selected

    def publish_acknowledgement_and_wait(self, timeout=600):
        with self.condition:
            self.suggestions = []
            self.providers = []
            self.acknowledgement_confirmed = None
            self.pending_type = "PROVIDER_ACKNOWLEDGEMENT"
            self.published = True
            self.condition.notify_all()

            ready = self.condition.wait_for(
                lambda: self.acknowledgement_confirmed is not None
                or self.completed,
                timeout=timeout,
            )
            if not ready:
                raise TimeoutError(
                    "Provider acknowledgement confirmation timed out."
                )
            if self.completed:
                raise RuntimeError(
                    "Automation ended before acknowledgement confirmation."
                )

            confirmed = self.acknowledgement_confirmed
            self.acknowledgement_confirmed = None
            self.published = False
            self.pending_type = None
            return confirmed

    def wait_for_initial_result(self, timeout=150):
        with self.condition:
            self.condition.wait_for(
                lambda: self.published or self.completed,
                timeout=timeout,
            )
            return {
                "published": self.published,
                "completed": self.completed,
                "pending_type": self.pending_type,
                "suggestions": self.suggestions,
                "providers": self.providers,
                "decision": self.decision,
                "result": self.result,
            }

    def choose(self, suggestion_id):
        with self.condition:
            if self.pending_type != "ADDRESS" or not self.published:
                raise ValueError("There is no pending address selection.")

            allowed = {
                item["suggestion_id"] for item in self.suggestions
            }
            if suggestion_id != "NONE_OF_THESE":
                if suggestion_id not in allowed:
                    raise ValueError("Invalid address suggestion ID.")

            if self.selected_suggestion_id is not None:
                raise ValueError(
                    "An address selection was already submitted."
                )

            self.selected_suggestion_id = suggestion_id
            self.condition.notify_all()

    def choose_provider(self, provider):
        with self.condition:
            if self.pending_type != "PROVIDER" or not self.published:
                raise ValueError("There is no pending provider selection.")

            matched = next(
                (
                    item for item in self.providers
                    if item.casefold() == provider.strip().casefold()
                ),
                None,
            )
            if matched is None:
                raise ValueError("The selected provider is not available.")

            if self.selected_provider is not None:
                raise ValueError(
                    "A provider selection was already submitted."
                )

            self.selected_provider = matched
            self.condition.notify_all()

    def choose_acknowledgement(self, confirmed: bool):
        with self.condition:
            if (
                self.pending_type != "PROVIDER_ACKNOWLEDGEMENT"
                or not self.published
            ):
                raise ValueError(
                    "There is no pending provider acknowledgement."
                )

            if self.acknowledgement_confirmed is not None:
                raise ValueError(
                    "An acknowledgement decision was already submitted."
                )

            self.acknowledgement_confirmed = confirmed
            self.condition.notify_all()

    def finish(self, result):
        with self.condition:
            self.result = result
            self.execution_finished_at = datetime.now(timezone.utc)
            self.completed = True
            self.published = False
            self.pending_type = None
            self.condition.notify_all()


class AddressSessionManager:
    def __init__(self):
        self._lock = threading.Lock()
        self._sessions: dict[str, AddressSelectionSession] = {}

    def create(self, order_id):
        with self._lock:
            if order_id in self._sessions:
                raise ValueError("An automation session already exists.")
            session = AddressSelectionSession()
            self._sessions[order_id] = session
            return session

    def get(self, order_id):
        with self._lock:
            return self._sessions.get(order_id)

    def remove(self, order_id):
        with self._lock:
            self._sessions.pop(order_id, None)


address_session_manager = AddressSessionManager()
