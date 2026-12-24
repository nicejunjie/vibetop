"""The Vibetop manager: the backend for every app.

core/      shared plumbing; imports nothing from the layers above
services/  one module per feature: state, processes and rules, no HTTP
handlers/  one mixin per API area: parse the request, call a service, reply
app.py     assembles the Handler and starts the server
"""
