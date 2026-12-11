
import asyncio
import threading

from dataclasses import dataclass, field
from typing import Any

from fastapi import WebSocket


@dataclass(eq=False)
class WebSocketClient:
    websocket: WebSocket
    loop: asyncio.AbstractEventLoop
    queue: asyncio.Queue = field(default_factory=asyncio.Queue)


class OrderWebSocketManager:
    """
    Maintains separate WebSocket connections for each order.

    Supports publishing events from synchronous worker threads
    to asynchronous WebSocket connections.
    """

    def __init__(self):
        self._connections: dict[str, list[WebSocketClient]] = {}
        self._lock = threading.RLock()

    async def connect(
        self,
        order_id: str,
        websocket: WebSocket,
    ) -> WebSocketClient:

        await websocket.accept()

        client = WebSocketClient(
            websocket=websocket,
            loop=asyncio.get_running_loop(),
        )

        with self._lock:
            self._connections.setdefault(order_id, []).append(client)

        return client

    def disconnect(
        self,
        order_id: str,
        client: WebSocketClient,
    ) -> None:

        with self._lock:
            clients = self._connections.get(order_id, [])

            if client in clients:
                clients.remove(client)

            if not clients:
                self._connections.pop(order_id, None)

    def connected_count(self, order_id: str) -> int:
        with self._lock:
            return len(self._connections.get(order_id, []))

    def publish(
        self,
        order_id: str,
        event: dict[str, Any],
    ) -> int:
        """
        Queue an event for every connected client of an order.

        This method is synchronous and safe to call from the
        existing background automation worker.
        """

        with self._lock:
            clients = list(self._connections.get(order_id, []))

        published = 0

        for client in clients:
            try:
                client.loop.call_soon_threadsafe(
                    client.queue.put_nowait,
                    event.copy(),
                )
                published += 1

            except RuntimeError:
                # The WebSocket event loop may already be closed.
                continue

        return published


order_websocket_manager = OrderWebSocketManager()
