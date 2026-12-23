"""Adapt the shared sandbox tool definitions to OMP host tools."""

from __future__ import annotations

from typing import Any

from jsonschema import ValidationError, validate

from ..tool_results import ToolResult, error_result
from ..tools import ControlPlaneToolClient, build_tools


class OmpTools:
    def __init__(self, client: ControlPlaneToolClient) -> None:
        self._tools = {tool.name: tool for tool in build_tools(client)}

    def specs(self) -> list[dict[str, Any]]:
        return [
            {
                "name": tool.name,
                "description": tool.description,
                "parameters": tool.input_schema,
                # Listed to the model by default, rather than as a shell command
                # it has to discover.
                "loadMode": "essential",
            }
            for tool in self._tools.values()
        ]

    async def call(self, name: str, arguments: dict[str, Any]) -> ToolResult:
        tool = self._tools.get(name)
        if tool is None:
            return error_result("Unknown or unavailable OpenInspect tool")
        try:
            validate(arguments, tool.input_schema)
        except ValidationError:
            return error_result("Invalid OpenInspect tool arguments")
        return await tool.handler(arguments)
