# Cortex-View Requirements

2026/12/30 rev1

These requirements must all be met by the code. This document has fixed numbers for requirements.
Requirements may be added or removed as the projects progresses, but no requirement IDs will ever
be reused to prevent confusion.

Sample requirements IDs: CV-UI-1, CV-API-99, CV-OBJ-12

All fulfilled requirements are traceable to code and test cases

Time (important to movement, position) is always in DTN, but can be expressed in other time, like
LMT (Local Mars Time), or UTC or local Earth time zone. DTN i9s a signed 64-bit # of milliseconds
since 2001-01-01 00:00:00

How two or more controlling simulators or humans use a single Cortex-View is outside the scope of
this document. For now.

The markdown version of these requirements MUST be proper markdown, and lines are limited to 100
characters, except in tables.

## UI Requirements

The UI is the visual that is displayed in a browser. In the future, this might be displayed in an
application (for example, a immersive 3D solar system in Apple Vision Pro).

* The Cortex-View Displays a solar system, by default the one humans now live in.
* CV can display other solar systems (e.g. Alpha-Centauri), with binary suns, other planets, etc...
* Each object in The Cortex-View can be added/removed via API
	* See Object Requirements
* CV can display orbits, flight paths of space ships, DTN-relays, asteroids
	* Basically CV can display any object that moves through space
* User controls can be controlled by mouse or keyboard
	* For example, spacebar is the same as pressing "fit" button with a mouse
* Hovering over a button will display it's hot-key
* Time can be slowed down, sped up, stopped, reversed
* While time is in DTN, it can be displayed in other forms
* Object paths can be expressed using trails and full orbits
* Communications are shown via streaks of light similar to a Star-Wars blaster (light has length)
	* E: DTN-Relay2 communicates to Starship 46 would be visualized as a short streak of red light
* Object name must be visible even if objects are close together, e.g. Earth/Moon, Jupiter/Ganymede
	* Names will never overlap, so they are always readable
* Cortex-View is capable of replaying a view in time
	* Objects may appear/disappear in the view, for example if a space craft lands, or leaves orbit 
	* See cortex-view-replay.md or .pdf
* The Legend can be hidden/viewed
* All controls can be hidden/viewed
	* For example, via APIs, the simulator might hide all controls
* Control panels are: Replay, Legend, Time, and View
* Any object can be hidden or viewed

## API Requirements

The API is how the Cortex-View is controlled.

* Cortex-View is the "view" in a model/view/controller
	* The view is controlled by Cortex-Sim or a human (e.g. via curl or another app)
* REST API is available via Curl
	* Examples provided in documentation
* API can be secured (e.g. TLS) or unsecured
* All visual elements the Cortex-View can be added/removed/modified via API
* Time given/received in DTN
* Time may also be given/received in UTC, ISO 8601, with optional milliseconds
	* e.g. "2026-12-30T17:50:13Z"
	* e.g. "2026-12-30T17:50:13.123Z"
	* e.g. "2026-12-30T05:50:13-12:00"
	* Cortex-View will convert between UTC and DTN Time (dealing with leap seconds)
	* Cortex-View can convert between local time and Zulu time
	* Everthing internally is DTN Time (applicable across the solar system)
* The Cortex-View can be controlled within a single computer
	* Current version uses a cortex-view-relay app to communicate with Cortex-View in browser
	* Future version **may** have back-end code to service the API
* Add object, update object, remove object, clear object by name
* Clear all objects
* Get/Set DTN
* Play/Pause
* Speed
* 

## Object Requirements

Each object in the Cortex-View can be added/removed/modified via API. Each object has at least the
following properties. A view can be empty with no objects, but it's not very interesting.

Properties:

* Name - Earth, Mars, Ceres, Ganymede, Starship 43, Serenity, etc...
* Image - small (for main display), and large (for brief)
* Brief	- a brief set of facts about the object, e.g. Aphelion, Orbital Period, etc...
	* The Brief is appropriate to each object.
	* For exampe a spacecraft may have it's tail # and Cortex Node ID
* Path - orbits, flightpath, etc...
	* Ideally enough math to predict future/past position of any object
* Position - instantaneous posistion, only needs to be updated enough for display
* DTN Node ID - use 0 for not a DTN node object (e.g. sun)

* Must support up to 128 objects without visible delay on typical modern laptop
* Must support 1024+ objects (ideally no limit with acceptable slowdown)

### Adding/Modifying/Removing Objects

Adding, modifying and removing objects should be done as a single transaction. The recommended
method is as follows:

* Pause Cortex-View (time stops, no movement)
* Add/remove/modify objects

## Replay Requirements

* Replay allows a given period of time for certain objects to be displayed
* The end time might be unbound
	* e.g. start at year 2000 and the planets keep orbiting until stopped
* Replay contains complete list of objects and starting DTN

## Test Requirements

* All features must be testable for limits, speeds, functionality
* Fuzz tests (handle bad inputs properly)

